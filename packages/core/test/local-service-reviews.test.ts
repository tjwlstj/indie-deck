import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { LocalServiceReviews } from '../../desktop/src/local-service-reviews.ts';

test('local checks require the current preview from this window and expire after five minutes', async t => {
  let clock = 10;
  const reviews = new LocalServiceReviews(() => clock);
  const other = new LocalServiceReviews(() => clock);
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { reviews.reset(); other.reset(); server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const review = () => {
    const preview = reviews.preview('llama.cpp', url);
    assert.equal(preview.ok, true);
    return preview;
  };
  const first = review();
  assert.deepEqual(await other.check(first.reviewId), { status: 'stale' });
  for (const id of [first, first.plan, { reviewId: first.reviewId }, null, undefined, '', 'not-a-review']) {
    assert.deepEqual(await reviews.check(id), { status: 'stale' });
  }
  const second = review();
  assert.notEqual(first.reviewId, second.reviewId);
  assert.deepEqual(await reviews.check(first.reviewId), { status: 'stale' });
  assert.deepEqual(reviews.preview('llama.cpp', url + '?key=private'), { ok: false, reason: 'address' });
  assert.deepEqual(await reviews.check(second.reviewId), { status: 'stale' });
  const cancelled = review();
  reviews.release(cancelled.reviewId);
  assert.deepEqual(await reviews.check(cancelled.reviewId), { status: 'stale' });
  const navigation = review();
  reviews.reset();
  assert.deepEqual(await reviews.check(navigation.reviewId), { status: 'stale' });
  for (const elapsed of [-1, 300_000, 300_001]) {
    const expired = review();
    clock += elapsed;
    assert.deepEqual(await reviews.check(expired.reviewId), { status: 'stale' });
  }
  assert.deepEqual(hits, []);
  const current = review();
  clock += 299_999;
  reviews.release(first.reviewId);
  assert.deepEqual(await reviews.check(current.reviewId), { status: 'compatible' });
  assert.deepEqual(await reviews.check(current.reviewId), { status: 'stale' });
  assert.deepEqual(hits, ['/health']);
});

test('local check cancellation and navigation close the old socket without cancelling a newer check', async t => {
  const reviews = new LocalServiceReviews();
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { reviews.reset(); server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  for (const mode of ['cancel', 'reload']) {
    const p = reviews.preview('ollama', origin);
    assert.ok(p.ok);
    const requested = once(server, 'request', { signal: AbortSignal.timeout(2000) });
    const pending = reviews.check(p.reviewId);
    const [, response] = await requested;
    const closed = once(response, 'close', { signal: AbortSignal.timeout(2000) });
    reviews.release('wrong-id');
    assert.deepEqual(await reviews.check(p.reviewId), { status: 'busy' });
    assert.deepEqual(reviews.preview('llama.cpp', origin), { ok: false, reason: 'busy' });
    if (mode === 'cancel') reviews.release(p.reviewId);
    else reviews.reset();
    const next = reviews.preview('llama.cpp', origin);
    assert.ok(next.ok);
    const current = reviews.check(next.reviewId);
    reviews.release(p.reviewId);
    assert.deepEqual(await pending, { status: 'cancelled' });
    assert.deepEqual(await current, { status: 'compatible' });
    await closed;
    assert.deepEqual(await reviews.check(p.reviewId), { status: 'stale' });
  }
  assert.deepEqual(hits, ['/api/tags', '/health', '/api/tags', '/health']);
});
