import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createOcrTools } from '../../desktop/src/ocr-tools.ts';
import { planOcrLaunch, type OcrProvider } from '../src/ocr-launch.ts';
import { readOcrLink, writeOcrLink } from '../src/ocr-links.ts';
import { digest } from '../src/util/game-record.ts';
import { ocrImage } from './fixtures/ocr-image.ts';

const windows = { skip: process.platform !== 'win32' };
const a = '1111111111111111', b = '2222222222222222';
const failure = (reason: string) => ({ ok: false, reason });
const success = { ok: true };
const denied = () => Object.assign(Error('fixture-private'), { code: 'EACCES' });

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-ocr-links-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(root, 'profile');
  const game = path.join(root, 'game A'), other = path.join(root, 'game B');
  const bin = path.join(root, '도구 & OCR');
  for (const dir of [game, other, bin]) await fs.mkdir(dir);
  const files = { mort: path.join(bin, 'MORT.exe'), lunatranslator: path.join(bin, 'LunaTranslator.exe') };
  await fs.writeFile(files.mort, ocrImage('x86'));
  await fs.writeFile(files.lunatranslator, ocrImage());
  const roots = new Map([[a, game], [b, other]]);
  const state = {
    now: Date.now(), picks: 0, scans: [] as string[], spawns: 0, stops: 0, probes: 0,
    events: [] as unknown[], allowed: true, readable: true,
    pick: async (tool: OcrProvider): Promise<string | undefined> => files[tool],
    scan: async (_signal: AbortSignal) => {},
  };
  // No OS process queries, Defender operations or actual program launches.
  const manager = () => createOcrTools({
    dataDir: home,
    gamePath(id) { const dir = roots.get(id); if (!dir) throw denied(); return dir; },
    now: () => state.now,
    async pick(tool) { state.picks++; return state.pick(tool); },
    async scan(file, signal) { state.scans.push(file); await state.scan(signal); },
    async creationTime() { state.probes++; return state.readable ? String(BigInt(state.now) * 10000n + 621355968000000000n) : undefined; },
    publish: message => state.events.push(message),
    spawn(plan) {
      state.spawns++;
      if (!state.allowed) throw denied();
      assert.deepEqual(plan.args, []);
      assert.deepEqual(plan.capabilities, { screen: false, clipboard: false, network: false });
      assert.equal(plan.recognition, 'unverified');
      assert.equal(plan.executable, files[plan.provider]);
      assert.equal(plan.cwd, bin);
      const child = Object.assign(new EventEmitter(), {
        pid: 31337, exitCode: null, signalCode: null, unref() {},
        kill() { state.stops++; setImmediate(() => child.emit('exit', 0)); return true; },
      });
      setImmediate(() => child.emit('spawn'));
      return child as unknown as ChildProcess;
    },
  });
  const api = manager();
  const choose = async (tool: OcrProvider = 'mort') => {
    const review = await api.choose(a, tool);
    assert.ok(review.ok);
    return review;
  };
  const save = async () => {
    assert.deepEqual(await api.save(a, (await choose()).reviewId), success);
    const saved = await api.link(a);
    assert.ok(saved.ok && saved.link);
    return saved;
  };
  const record = path.join(home, 'ocr-links', digest(['ocr-links', game.toLowerCase()]) + '.json');
  return { game, other, files, home, roots, api, state, choose, manager, save, record };
}

test('OCR IPC accepts only registered game IDs, tool IDs and original review IDs for the same game', windows, async t => {
  const { game, files, home, api, state, choose } = await fixture(t);
  for (const id of [null, game, files.mort, { id: a }, 'aaaaaaaaaaaaaaaa']) {
    assert.deepEqual(await api.link(id as string), failure('stale'));
    assert.deepEqual(await api.choose(id as string, 'mort'), failure('stale'));
  }
  for (const tool of [files.mort, { provider: 'mort', args: [game] }, null]) {
    assert.deepEqual(await api.choose(a, tool), failure('provider'));
  }
  assert.equal(state.picks, 0);
  const { reviewId, plan } = await choose();
  for (const id of [files.mort, { reviewId }, structuredClone(plan), null]) {
    assert.deepEqual(await api.launch(a, id), failure('stale'));
    assert.deepEqual(await api.save(a, id), failure('stale'));
  }
  assert.deepEqual(await api.launch(b, reviewId), failure('stale'));
  assert.deepEqual(await api.save(b, reviewId), failure('stale'));
  assert.deepEqual([state.probes, state.spawns, state.scans], [0, 0, []]);
  await assert.rejects(fs.stat(home), { code: 'ENOENT' });
});

test('choosing, saving, reopening and clearing a link do not launch, scan or write into the game', windows, async t => {
  const { api, state, manager, game, other, files, home, record, choose } = await fixture(t);
  assert.deepEqual(await api.preview(a), failure('unlinked'));
  const picked = await choose();
  assert.equal(picked.saved, false);
  await assert.rejects(fs.stat(home), { code: 'ENOENT' });
  assert.deepEqual(await api.save(a, picked.reviewId), success);
  assert.deepEqual(await api.launch(a, picked.reviewId), failure('stale'));
  const reopened = manager();
  const saved = await reopened.link(a);
  assert.ok(saved.ok);
  assert.deepEqual(saved.link, { provider: 'mort', executable: files.mort });
  assert.deepEqual(await reopened.preview(b), failure('unlinked'));
  const preview = await reopened.preview(a);
  assert.ok(preview.ok && preview.saved);
  assert.notEqual(preview.reviewId, picked.reviewId);
  assert.deepEqual(await reopened.save(a, preview.reviewId), failure('stale'));
  assert.deepEqual(await reopened.clear(b, saved.revision), failure('stale'));
  assert.deepEqual(await reopened.clear(a, saved.revision), success);
  assert.deepEqual(await reopened.clear(a, saved.revision), failure('stale'));
  assert.doesNotMatch(await fs.readFile(record, 'utf8'), /exe|witness|provider|OCR|game A/);
  assert.deepEqual([state.picks, state.probes, state.scans, state.spawns], [1, 0, [], 0]);
  assert.deepEqual([await fs.readdir(game), await fs.readdir(other)], [[], []]);
});

test('a one-shot launch never stores a link and only its own verified session may stop it', windows, async t => {
  const { state, api, home, files, choose } = await fixture(t);
  const { reviewId } = await choose('lunatranslator');
  assert.deepEqual(await api.launch(a, reviewId), success);
  assert.deepEqual(state.scans, [files.lunatranslator]);
  assert.doesNotMatch(JSON.stringify(state.events), /exe|31337|도구|game A/);
  const running = api.status();
  assert.ok(running.sessionId && running.state === 'running');
  assert.equal(running.provider, 'lunatranslator');
  assert.equal(running.gameId, a);
  assert.deepEqual(await api.choose(b, 'mort'), failure('busy'));
  for (const id of [31337, a, reviewId, undefined]) assert.deepEqual(await api.stop(id), failure('ownership'));
  assert.equal(state.stops, 0);
  api.resetReview();
  assert.deepEqual(await api.stop(running.sessionId), success);
  assert.deepEqual(await api.stop(running.sessionId), failure('ownership'));
  assert.deepEqual(await api.launch(a, reviewId), failure('stale'));
  assert.deepEqual([state.spawns, state.stops, api.status().state], [1, 1, 'idle']);
  await assert.rejects(fs.stat(home), { code: 'ENOENT' });
});

test('a saved path stays visible when missing or replaced, but cannot authorize even an equal-byte replacement', windows, async t => {
  const { api, files, state, save } = await fixture(t);
  const saved = await save();
  const old = files.mort + '.old';
  await fs.rename(files.mort, old);
  assert.deepEqual(await api.link(a), saved);
  assert.deepEqual(await api.preview(a), failure('executable'));
  await fs.copyFile(old, files.mort);
  assert.deepEqual(await api.preview(a), failure('stale'));
  assert.deepEqual(await api.link(a), saved);
  assert.deepEqual([state.scans, state.probes, state.spawns], [[], 0, 0]);
});

test('picker cancellation, reload, released reviews and superseding choices revoke authority', windows, async t => {
  const { api, files, state, choose } = await fixture(t);
  const pick = state.pick;
  state.pick = async () => undefined;
  assert.deepEqual(await api.choose(a, 'mort'), failure('cancelled'));
  state.pick = async () => { api.resetReview(); return files.mort; };
  assert.deepEqual(await api.choose(a, 'mort'), failure('cancelled'));
  state.pick = pick;
  const first = await choose();
  const second = await choose();
  assert.deepEqual(await api.launch(a, first.reviewId), failure('stale'));
  api.release(second.reviewId);
  assert.deepEqual(await api.save(a, second.reviewId), failure('stale'));
  const last = await choose();
  api.resetReview();
  assert.deepEqual(await api.launch(a, last.reviewId), failure('stale'));
  assert.deepEqual([state.probes, state.scans, state.spawns], [0, [], 0]);
});

test('a link changed by a second window while the picker is open invalidates the selection', windows, async t => {
  const { api, manager, files, state, save } = await fixture(t);
  const saved = await save();
  const peer = manager();
  state.pick = async () => {
    assert.deepEqual(await api.preview(a), failure('busy'));
    assert.deepEqual(await peer.clear(a, saved.revision), success);
    return files.lunatranslator;
  };
  assert.deepEqual(await api.choose(a, 'lunatranslator'), failure('stale'));
  assert.deepEqual(await api.preview(a), failure('unlinked'));
  assert.deepEqual([state.probes, state.scans, state.spawns], [0, [], 0]);
});

test('expired reviews, clock rollback and a reassigned game block both save and launch', windows, async t => {
  const { api, state, choose, roots, game, other } = await fixture(t);
  for (const action of [api.save, api.launch]) {
    for (const delta of [-1, 300000, 0]) {
      const { reviewId } = await choose();
      state.now += delta;
      if (!delta) roots.set(a, other);
      assert.deepEqual(await action(a, reviewId), failure('stale'));
      roots.set(a, game);
    }
  }
  assert.deepEqual([state.probes, state.scans, state.spawns], [0, [], 0]);
});

test('revoking a matching review or leaving the page aborts the scan; another token cannot cancel it', windows, async t => {
  const { state, api, choose } = await fixture(t);
  for (const action of ['release', 'reset']) {
    const { reviewId } = await choose();
    let didAbort = false;
    state.scan = async signal => {
      api.release('other');
      assert.equal(signal.aborted, false);
      if (action === 'release') api.release(reviewId); else api.resetReview();
      didAbort = signal.aborted;
      throw denied();
    };
    assert.deepEqual(await api.launch(a, reviewId), failure('cancelled'));
    assert.equal(didAbort, true);
    assert.equal(api.status().state, 'idle');
  }
  assert.equal(state.spawns, 0);
});

test('changing the link, tool, game directory or approval age during a scan invalidates launch', windows, async t => {
  for (const issue of ['link', 'tool', 'game', 'age']) {
    const { api, manager, files, game, state, save } = await fixture(t);
    const saved = await save();
    const review = await api.preview(a);
    assert.ok(review.ok);
    state.scan = async () => {
      if (issue === 'link') assert.deepEqual(await manager().clear(a, saved.revision), success);
      if (issue === 'tool') await fs.appendFile(files.mort, 'changed');
      if (issue === 'game') { await fs.rename(game, game + '.old'); await fs.mkdir(game); }
      if (issue === 'age') state.now += 300000;
    };
    assert.deepEqual(await api.launch(a, review.reviewId), failure('stale'), issue);
    assert.deepEqual([state.scans, state.spawns, api.status().state], [[files.mort], 0, 'idle']);
  }
});

test('permission failures from the picker, timestamp, scanner or OS return bounded reasons without retry', windows, async t => {
  const { api, state, choose } = await fixture(t);
  const pick = state.pick;
  state.pick = async () => { throw denied(); };
  assert.deepEqual(await api.choose(a, 'mort'), failure('failed'));
  state.pick = pick;
  state.readable = false;
  assert.deepEqual(await api.launch(a, (await choose()).reviewId), failure('unavailable'));
  assert.deepEqual(state.scans, []);
  state.readable = true;
  state.scan = async () => { throw denied(); };
  const review = await choose();
  assert.deepEqual(await api.launch(a, review.reviewId), failure('scan'));
  assert.deepEqual(await api.launch(a, review.reviewId), failure('stale'));
  assert.equal(state.spawns, 0);
  state.scan = async () => {};
  state.allowed = false;
  assert.deepEqual(await api.launch(a, (await choose()).reviewId), failure('failed'));
  assert.deepEqual([state.spawns, api.status().state], [1, 'idle']);
});

test('denied file access rejects startup and preserves the unreadable record without fallback', windows, async t => {
  const { api, choose, state, save } = await fixture(t);
  const first = await choose();
  const prevent = () => t.mock.method(fs, 'open', async () => { throw denied(); });
  const executable = prevent();
  try { assert.deepEqual(await api.launch(a, first.reviewId), failure('stale')); }
  finally { executable.mock.restore(); }
  const saved = await save();
  const storage = prevent();
  try {
    assert.deepEqual(await api.preview(a), failure('storage'));
    assert.deepEqual(await api.clear(a, saved.revision), failure('storage'));
  } finally { storage.mock.restore(); }
  assert.deepEqual(await api.link(a), saved);
  assert.deepEqual([state.probes, state.scans, state.spawns], [0, [], 0]);
});

test('a changed game link invalidates old reviews and clear operations even after restoring the same link', windows, async t => {
  const { api, manager, save, state } = await fixture(t);
  const saved = await save();
  const prior = await api.preview(a);
  assert.ok(prior.ok);
  const peer = manager();
  assert.deepEqual(await peer.clear(a, saved.revision), success);
  const replacement = await peer.choose(a, 'mort');
  assert.ok(replacement.ok);
  assert.deepEqual(await peer.save(a, replacement.reviewId), success);
  const fresh = await peer.link(a);
  assert.ok(fresh.ok);
  assert.deepEqual(fresh.link, saved.link);
  assert.notEqual(fresh.revision, saved.revision);
  assert.deepEqual(await api.launch(a, prior.reviewId), failure('stale'));
  assert.deepEqual(await api.clear(a, saved.revision), failure('stale'));
  assert.deepEqual(await api.link(a), fresh);
  assert.deepEqual([state.scans, state.spawns], [[], 0]);
});

test('concurrent writers commit at most one revision and leave no staging file', windows, async t => {
  const { api, manager, choose, record } = await fixture(t);
  const peer = manager();
  const first = await choose();
  const second = await peer.choose(a, 'lunatranslator');
  assert.ok(second.ok);
  const replies = await Promise.all([api.save(a, first.reviewId), peer.save(a, second.reviewId)]);
  assert.equal(replies.filter(r => r.ok).length, 1);
  assert.ok(replies.some(r => !r.ok && ['busy', 'stale'].includes(r.reason)));
  const current = await api.link(a);
  assert.ok(current.ok);
  assert.equal(current.link?.provider, replies[0]!.ok ? 'mort' : 'lunatranslator');
  assert.deepEqual(await fs.readdir(path.dirname(record)), [path.basename(record)]);
});

test('an interrupted first save blocks even empty-link operations without deleting its pending file', windows, async t => {
  const { api, choose, record } = await fixture(t);
  const empty = await api.link(a);
  assert.ok(empty.ok && empty.link === null);
  const picked = await choose();
  await fs.mkdir(path.dirname(record), { recursive: true });
  const pending = record + '.pending';
  await fs.writeFile(pending, 'interrupted');
  assert.deepEqual(await api.save(a, picked.reviewId), failure('busy'));
  assert.deepEqual(await api.clear(a, empty.revision), failure('busy'));
  assert.deepEqual(await api.preview(a), failure('busy'));
  assert.equal(await fs.readFile(pending, 'utf8'), 'interrupted');
  await assert.rejects(fs.stat(record), { code: 'ENOENT' });
});

test('interrupted writes, damaged JSON and checksum-valid malformed records block reads and preserve data', windows, async t => {
  const { api, save, record, game } = await fixture(t);
  const saved = await save();
  const original = await fs.readFile(record, 'utf8');
  const pending = record + '.pending';
  await fs.writeFile(pending, 'interrupted');
  assert.deepEqual(await api.link(a), failure('busy'));
  assert.deepEqual(await api.clear(a, saved.revision), failure('busy'));
  assert.equal(await fs.readFile(pending, 'utf8'), 'interrupted');
  assert.equal(await fs.readFile(record, 'utf8'), original);
  await fs.unlink(pending);
  const { body } = JSON.parse(original);
  const encode = (link: unknown) => {
    const altered = { ...body, link };
    return JSON.stringify({ checksum: digest(altered), body: altered });
  };
  for (const raw of ['{', original.replace('mort', 'fake'), encode({ ...body.link, args: [game] }),
    encode({ ...body.link, executable: path.join(game, 'MORT.exe') }), encode({ ...body.link, witness: 'invalid' })]) {
    await fs.writeFile(record, raw);
    assert.deepEqual(await api.link(a), failure('storage'));
    assert.deepEqual(await api.preview(a), failure('storage'));
    assert.deepEqual(await api.clear(a, saved.revision), failure('storage'));
    assert.equal(await fs.readFile(record, 'utf8'), raw);
  }
});

test('no tool may be selected inside its game and the storage tree cannot overlap or redirect into it', windows, async t => {
  const { api, game, home, state } = await fixture(t);
  const local = path.join(game, 'MORT.exe');
  await fs.writeFile(local, ocrImage());
  state.pick = async () => local;
  assert.deepEqual(await api.choose(a, 'mort'), failure('executable'));
  await assert.rejects(readOcrLink(game, game), { reason: 'storage' });
  await fs.symlink(game, home, 'junction');
  assert.deepEqual(await api.link(a), failure('storage'));
  assert.deepEqual(await fs.readdir(game), ['MORT.exe']);
});

test('core rejects cloned plans, missing approval at publication and stale revisions without replacing a link', windows, async t => {
  const { game, home, files, record } = await fixture(t);
  const { revision } = await readOcrLink(game, home);
  const plan = await planOcrLaunch('mort', files.mort);
  assert.ok(plan.ok);
  await assert.rejects(writeOcrLink(game, revision, structuredClone(plan.plan), () => true, home), { reason: 'stale' });
  let checks = 0;
  await assert.rejects(writeOcrLink(game, revision, plan.plan, () => ++checks === 1, home), { reason: 'stale' });
  assert.equal(checks, 2);
  assert.deepEqual(await fs.readdir(path.dirname(record)), []);
  await writeOcrLink(game, revision, plan.plan, () => true, home);
  const saved = await readOcrLink(game, home);
  assert.equal(saved.link?.executable, files.mort);
  await assert.rejects(writeOcrLink(game, revision, null, () => true, home), { reason: 'stale' });
  assert.deepEqual(await readOcrLink(game, home), saved);
});
