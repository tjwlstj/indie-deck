import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigWriteReviews } from '../../desktop/src/config-write-reviews.ts';

const source = { gameId: 'game-a', gameRevision: 2, translatorId: 'xunity-autotranslator', revision: 'private-file-receipt-evidence' };
const value = 'fixture-ONLY-1234';
const edits = [{ id: 'provider:Fixture:Key', value }];
const plan = {
  changes: [{ ...edits[0]!, section: 'Fixture', key: 'Key', from: '', to: value, isSecret: true }],
  issues: [], valid: true, patch: { Fixture: { Key: value } },
};

test('the selected host belongs only to its form and cannot be reused across a close or host switch', () => {
  const reviews = new ConfigWriteReviews();
  const melon = { ...source, selectedHost: 'melonmod' };
  const bep = { ...source, selectedHost: 'bepinex' };
  const first = reviews.remember(melon);
  const second = reviews.remember(melon);
  assert.ok(first && second && first !== second);
  assert.equal(reviews.selectedHost(first), 'melonmod');
  assert.equal(reviews.preview(first, bep, edits, plan).stale, true);
  const old = reviews.preview(first, melon, edits, plan);
  assert.ok(old.reviewId);
  reviews.release(first);
  assert.equal(reviews.take(old.reviewId), undefined);
  assert.equal(reviews.selectedHost(first), undefined);
  const verify = reviews.take(reviews.preview(second, melon, edits, plan).reviewId);
  assert.equal(verify?.selectedHost, 'melonmod');
  assert.equal(verify?.(bep, edits, plan), false);
  assert.equal(verify?.(source, edits, plan), false);
  assert.equal(verify?.(melon, edits, plan), true);
});

test('config previews expose only random handles and a write consumes one approval once', () => {
  const reviews = new ConfigWriteReviews();
  const form = reviews.remember(source);
  const preview = reviews.preview(form, source, edits, plan);
  assert.ok(form && preview.reviewId);
  assert.notEqual(form, preview.reviewId);
  assert.deepEqual(Object.keys(preview).sort(), ['reviewId', 'stale']);
  const visible = JSON.stringify({ form, preview, reviews });
  for (const secret of [source.revision, value, edits[0]!.id]) assert.ok(!visible.includes(secret));
  for (const invalid of [undefined, null, form, '', {}, source.revision]) assert.equal(reviews.take(invalid), undefined);
  const verify = reviews.take(preview.reviewId);
  assert.equal(reviews.take(preview.reviewId), undefined, 'a failed read cannot replay the approval');
  assert.equal(verify?.({ ...source }, structuredClone(edits), structuredClone(plan)), true);
});

test('source changes before preview and before write invalidate the loaded form and approval', () => {
  const reviews = new ConfigWriteReviews();
  assert.equal(reviews.remember({ ...source, revision: undefined }), undefined);
  for (const override of [{ gameId: 'game-b' }, { gameRevision: 3 }, { translatorId: 'other' },
    { revision: undefined }, { revision: 'new-file-path-or-receipt' }]) {
    const changed = { ...source, ...override };
    const form = reviews.remember(source);
    assert.deepEqual(reviews.preview(form, changed, edits, plan), { stale: true });
    const { reviewId } = reviews.preview(form, source, edits, plan);
    assert.equal(reviews.take(reviewId)?.(changed, edits, plan), false);
    assert.equal(reviews.take(reviewId), undefined);
  }
});

test('a matching redacted suffix cannot authorize different inputs, INI patches or warnings', () => {
  const reviews = new ConfigWriteReviews();
  const form = reviews.remember(source);
  const approve = () => reviews.take(reviews.preview(form, source, edits, plan).reviewId);
  const changed = 'another-ONLY-1234';
  assert.equal(approve()?.(source, [{ id: edits[0]!.id, value: changed }], plan), false);
  assert.equal(approve()?.(source, edits, { ...plan, patch: { Fixture: { Key: changed } } }), false);
  assert.equal(approve()?.(source, edits, { ...plan, valid: false }), false);
  assert.equal(approve()?.(source, edits, { ...plan, issues: [{ id: 'other', severity: 'warn', message: 'Changed' }] }), false);
});

test('replacement, invalid, empty and expired previews cannot approve stale writes', () => {
  const reviews = new ConfigWriteReviews();
  const form = reviews.remember(source);
  const { reviewId: first } = reviews.preview(form, source, edits, plan);
  const { reviewId: second } = reviews.preview(form, source, edits, plan);
  assert.ok(first && second && first !== second);
  assert.equal(reviews.take(first), undefined);
  assert.equal(reviews.preview(form, source, edits, { ...plan, valid: false }).reviewId, undefined);
  assert.equal(reviews.take(second), undefined);
  assert.equal(reviews.preview(form, source, [], { ...plan, changes: [] }).reviewId, undefined);
  const { reviewId } = reviews.preview(form, source, edits, plan);
  for (let n = 0; n < 100; n++) reviews.remember({ ...source, gameId: 'other-' + n });
  assert.equal(reviews.take(reviewId), undefined);
  assert.equal(reviews.preview(form, source, edits, plan).stale, true);
});

test('identical detail refreshes keep the current approval without resurrecting consumed handles', () => {
  const reviews = new ConfigWriteReviews();
  const form = reviews.remember(source);
  const { reviewId } = reviews.preview(form, source, edits, plan);
  for (let i = 0; i < 101; i++) assert.equal(reviews.remember({ ...source }), form);
  assert.equal(reviews.take(reviewId)?.(source, edits, plan), true);
  assert.equal(reviews.remember(source), form);
  assert.equal(reviews.take(reviewId), undefined);
  assert.notEqual(reviews.remember({ ...source, revision: 'replaced' }), form);
});
