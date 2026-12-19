import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { checkPush, decideRelease } from '../../../scripts/release-gate.mjs';

const main = 'refs/heads/main', tag = 'v0.1.10', latest = 'v0.1.9', key = 'refs/tags/' + tag;
const sha = 'a'.repeat(40), tagObject = 'b'.repeat(40), other = 'c'.repeat(40);
const refs = { [main]: sha };
const annotated = { ...refs, [key]: tagObject, [key + '^{}']: sha };
const published = { tag: latest, id: 1, draft: false, preview: false };
const draft = { ...published, tag, id: 2, draft: true };
const notes = '## [Unreleased]\r\n\r\n## [0.1.10] - 2026-12-20\r\n\r\n- 변경점\r\n## [0.1.9]\r\n- Earlier';
const base = { tag, sha, latest, releases: [published], refs, ref: main, notes };
const repo = 'tjwlstj/indie-deck';
const event = { ref: main, after: sha, repository: { full_name: repo }, deleted: false, forced: false };
const env = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_REF: main };

test('only the canonical repository push of the selected main SHA or matching tag can publish', () => {
  checkPush(env, event, tag, sha);
  checkPush({ ...env, GITHUB_REF: key }, { ...event, ref: key }, tag, sha);
  for (const name of ['pull_request', 'pull_request_target', 'schedule', 'workflow_dispatch']) {
    assert.throws(() => checkPush({ ...env, GITHUB_EVENT_NAME: name }, event, tag, sha));
  }
  for (const change of [{ forced: true }, { deleted: true }, { after: other }, { repository: { full_name: 'fork/repo' } }]) {
    assert.throws(() => checkPush(env, { ...event, ...change }, tag, sha));
  }
  for (const ref of ['refs/heads/topic', 'refs/tags/v0.1.11']) {
    assert.throws(() => checkPush({ ...env, GITHUB_REF: ref }, { ...event, ref }, tag, sha));
  }
});

test('numeric patch increments can publish, exact published versions are idempotent even after later commits', () => {
  assert.equal(decideRelease(base), 'create');
  assert.equal(decideRelease({ ...base, tag: latest, refs: { ...refs, ['refs/tags/' + latest]: other } }), 'published');
  for (const version of ['v0.1.8', 'v0.1.010', '0.1.10', 'v1.0.0-rc.1', 'v0.1.10+abc']) {
    assert.throws(() => decideRelease({ ...base, tag: version }));
  }
});

test('release notes must be the newest numbered entry, unambiguous and nonempty', () => {
  for (const bad of ['', '## [0.1.10]\n\n## [0.1.9]\n- old', notes + '\n## [0.1.10]\n- duplicate',
    '## [0.2.0]\n- future\n' + notes]) {
    assert.throws(() => decideRelease({ ...base, notes: bad }), /CHANGELOG/);
  }
});

test('stale builds, missing evidence, newer tags or releases and existing drafts block publication', () => {
  for (const change of [
    { refs: {} }, { refs: { [main]: other } }, { releases: [] }, { releases: [published, {}] },
    { refs: { ...refs, 'refs/tags/v0.2.0': other } },
    { releases: [published, { ...published, tag: 'v0.2.0' }] },
    { releases: [published, draft] }, { releases: [published, { ...draft, draft: false, preview: true }] },
  ]) assert.throws(() => decideRelease({ ...base, ...change }));
});

test('only an existing annotated tag resolving to the exact tested commit permits recovery', () => {
  assert.equal(decideRelease({ ...base, refs: annotated, ref: key }), 'reuse');
  assert.equal(decideRelease({ ...base, refs: annotated }), 'reuse');
  for (const invalid of [refs, { ...refs, [key]: sha }, { ...annotated, [key + '^{}']: other }]) {
    assert.throws(() => decideRelease({ ...base, refs: invalid, ref: key }));
  }
});

test('pre-publication check pins draft ID, stable status, tag object and main again', () => {
  const ready = { ...base, refs: annotated, draftId: draft.id, tagObject, releases: [published, draft] };
  assert.equal(decideRelease(ready), 'reuse');
  for (const change of [
    { draftId: 3 }, { tagObject: other }, { refs }, { tagObject: undefined },
    { refs: { ...annotated, [main]: other } }, { releases: [published, draft, draft] },
    { releases: [published, { ...draft, draft: false }] }, { releases: [published, { ...draft, preview: true }] },
  ]) assert.throws(() => decideRelease({ ...ready, ...change }));
});

test('only the dependent publishing job may write and it must use the Windows artifact from this run', () => {
  const workflow = (name: string) => yaml.load(readFileSync(new URL('../../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8')) as any;
  const ci = workflow('ci'), release = workflow('release');
  assert.equal(ci.permissions.contents, 'read');
  assert.equal(ci.jobs.release.uses, './.github/workflows/release.yml');
  assert.deepEqual(ci.jobs.release.needs, ['candidate', 'build', 'registry-freshness']);
  assert.match(ci.jobs.release.if, /success\(\)/);
  assert.deepEqual(Object.keys(release.on), ['workflow_call']);
  assert.equal(release.jobs.publish.permissions.contents, 'write');
  assert.equal(release.jobs.publish.concurrency['cancel-in-progress'], false);
  const steps = ci.jobs.build.steps;
  const stage = steps.find((s: any) => s.with?.name?.startsWith('windows-release-'));
  const publish = release.jobs.publish.steps;
  const download = publish.find((s: any) => s.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with.name, stage.with.name);
  assert.equal(download.with['digest-mismatch'], 'error');
  for (const check of ['npm run verify', 'desktop:keys', 'check-installer-lifecycle', 'check-security-flow', 'prepare-release-assets']) {
    const i = steps.findIndex((s: any) => s.run?.includes(check));
    assert.ok(i >= 0 && i < steps.indexOf(stage), check);
  }
  assert.match(publish.map((s: any) => s.run).join('\n'), /release:assets[\s\S]*reserve[\s\S]*publish-release/);
});
