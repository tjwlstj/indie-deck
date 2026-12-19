// Local "plan" is read-only. The two publication phases are confined to the
// original repository's push workflow, using the exact SHA that passed CI.
import { execFileSync } from 'node:child_process';
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const repo = 'tjwlstj/indie-deck';
const main = 'refs/heads/main';
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const shaPattern = /^[0-9a-f]{40}$/;
function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function compare(a, b) {
  requireThat(stable.test(a) && stable.test(b), 'Expected stable vX.Y.Z versions.');
  const left = a.slice(1).split('.').map(BigInt);
  const right = b.slice(1).split('.').map(BigInt);
  for (const i of [0, 1, 2]) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function checkPush(env, event, tag, sha) {
  requireThat(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === repo &&
    env.GITHUB_EVENT_NAME === 'push' && event.repository?.full_name === repo &&
    event.deleted === false && event.forced === false && env.GITHUB_REF === event.ref &&
    (event.ref === main || event.ref === 'refs/tags/' + tag) &&
    shaPattern.test(sha) && env.GITHUB_SHA === sha, 'Untrusted push, ref or commit.');
  if (event.ref === main) requireThat(event.after === sha, 'Push does not match checked commit.');
}

export function checkNotes(text, tag) {
  const sections = text.split(/^## /m).slice(1);
  const numbered = sections.filter(s => /^\[\d/.test(s));
  const heading = '[' + tag.slice(1) + ']';
  requireThat(numbered[0]?.startsWith(heading) && numbered.filter(s => s.startsWith(heading)).length === 1 &&
    /^[ \t]*[-*] +\S/m.test(numbered[0]), 'Expected one nonempty newest CHANGELOG section for ' + tag);
}

// Never infer absence from an API failure. Public versions are immutable,
// including when a later docs-only commit still has the same package version.
export function decideRelease({ tag, latest, releases, refs, sha, ref, notes, draftId, tagObject }) {
  requireThat(shaPattern.test(sha) && refs[main] && shaPattern.test(refs[main]), 'Missing main or candidate SHA.');
  const order = compare(tag, latest);
  requireThat(Array.isArray(releases) && releases.every(r => typeof r.tag === 'string' &&
    typeof r.draft === 'boolean' && typeof r.preview === 'boolean' && Number.isSafeInteger(r.id)) &&
    releases.some(r => r.tag === latest && !r.draft && !r.preview), 'Incomplete release inventory.');
  requireThat(order >= 0, 'Refusing a downgrade from ' + latest);
  const matches = releases.filter(r => r.tag === tag);
  if (order === 0 && !draftId && matches.length === 1 && !matches[0].draft && !matches[0].preview) return 'published';
  requireThat(order > 0, 'Latest release changed during publication.');
  requireThat(refs[main] === sha, 'Candidate is no longer the tip of main.');
  checkNotes(notes, tag);
  for (const existing of [...releases.map(r => r.tag), ...Object.keys(refs).map(r => r.replace(/^refs\/tags\//, ''))]) {
    if (stable.test(existing)) requireThat(compare(existing, tag) <= 0, 'A newer version already exists: ' + existing);
  }
  if (draftId !== undefined) {
    requireThat(matches.length === 1 && matches[0].draft && !matches[0].preview &&
      matches[0].id === draftId && shaPattern.test(tagObject), 'Draft identity or status changed.');
  } else {
    requireThat(matches.length === 0, 'Existing draft or prerelease requires review. No files were replaced.');
  }
  const key = 'refs/tags/' + tag;
  const object = refs[key];
  if (!object) {
    requireThat(!draftId && ref === main && !refs[key + '^{}'], 'Expected annotated tag is missing.');
    return 'create';
  }
  requireThat(shaPattern.test(object) && refs[key + '^{}'] === sha &&
    (!tagObject || object === tagObject), 'Tag is lightweight, moved or belongs to another commit.');
  return 'reuse';
}

const command = (file, args) => execFileSync(file, args, {
  encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '', GIT_TERMINAL_PROMPT: '0' },
}).trim();
function api(endpoint, ...args) {
  return JSON.parse(command('gh', ['api', '--hostname', 'github.com', 'repos/' + repo + '/' + endpoint, ...args]));
}
function remoteRefs() {
  const result = command('git', ['ls-remote', 'https://github.com/' + repo + '.git', main, 'refs/tags/v*']);
  return Object.fromEntries(result.split(/\r?\n/).map(line => {
    const [hash, name] = line.split('\t');
    requireThat(name && shaPattern.test(hash), 'Malformed remote refs.');
    return [name, hash];
  }));
}

function run([phase, expectedTag, expectedSha, id, ...extra], env) {
  const tag = 'v' + JSON.parse(readFileSync('package.json', 'utf8')).version;
  const sha = command('git', ['rev-parse', 'HEAD']);
  requireThat(stable.test(tag) && ['plan', 'candidate', 'reserve', 'confirm'].includes(phase) && !extra.length,
    'Invalid release operation or version.');
  const local = phase === 'plan';
  const writing = phase === 'reserve' || phase === 'confirm';
  if (!local) checkPush(env, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')), tag, sha);
  if (writing) requireThat(expectedTag === tag && expectedSha === sha, 'Candidate tag or commit changed.');
  if (phase === 'confirm') requireThat(/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)), 'Invalid draft ID.');
  const latest = api('releases/latest').tag_name;
  const releases = command('gh', ['api', '--hostname', 'github.com', 'repos/' + repo + '/releases?per_page=100',
    '--paginate', '--jq', '.[] | {tag: .tag_name, id, draft, preview: .prerelease}'])
    .split(/\r?\n/).map(line => JSON.parse(line));
  const state = {
    tag, latest, releases, sha, notes: readFileSync('CHANGELOG.md', 'utf8'), refs: remoteRefs(),
    ref: local ? main : env.GITHUB_REF,
    ...(phase === 'confirm' ? { draftId: Number(id), tagObject: env.RELEASE_TAG_OBJECT } : {}),
  };
  // Allow an unpublished local working tree to preview its plan before push.
  if (local) state.sha = state.refs[main];
  const decision = decideRelease(state);
  console.log('[release] ' + latest + ' -> ' + tag + ' / ' + decision +
    (local ? ' (read-only preview against origin/main, no CI approval)' : ' / ' + sha));
  if (decision === 'published') {
    requireThat(!writing, 'Release already published. Stopping this attempt.');
    return;
  }
  command(process.execPath, ['scripts/check-release.mjs', tag]);
  if (phase === 'candidate') appendFileSync(env.GITHUB_OUTPUT, 'tag=' + tag + '\n');
  if (phase !== 'reserve') return;
  const key = 'refs/tags/' + tag;
  let object = state.refs[key];
  if (decision === 'create') {
    const created = api('git/tags', '-X', 'POST', '-f', 'tag=' + tag, '-f', 'message=IndieDeck ' + tag,
      '-f', 'object=' + sha, '-f', 'type=commit');
    object = created.sha;
    requireThat(shaPattern.test(object) && created.object?.sha === sha && created.tag === tag, 'Unexpected tag object.');
    api('git/refs', '-X', 'POST', '-f', 'ref=' + key, '-f', 'sha=' + object);
  }
  requireThat(decideRelease({ ...state, refs: remoteRefs(), tagObject: object }) === 'reuse', 'Tag was not persisted.');
  appendFileSync(env.GITHUB_ENV, 'RELEASE_TAG_OBJECT=' + object + '\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { run(process.argv.slice(2), process.env); }
  catch (error) { console.error('[release] ' + error.message); process.exitCode = 1; }
}
