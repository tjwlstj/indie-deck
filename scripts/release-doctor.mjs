import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';

const exec = promisify(execFile);
const repo = 'tjwlstj/indie-deck';
const web = 'https://github.com/' + repo + '/actions/runs/';
const usage = '사용법: npm run release:doctor -- <실행 ID 또는 IndieDeck 실행 URL> [--attempt N]';
const unsuccessful = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'stale', 'neutral', 'skipped']);
const isId = value => Number.isSafeInteger(value) && value > 0;

function parseArgs(args) {
  const [target, option, value] = args;
  if (![1, 3].includes(args.length) || (args.length === 3 && option !== '--attempt')) throw new Error(usage);
  const match = /^https:\/\/github\.com\/tjwlstj\/indie-deck\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?\/?$/.exec(target);
  const id = Number(match?.[1] ?? (/^[1-9]\d*$/.test(target) ? target : NaN));
  const attempt = value ?? match?.[2];
  if (!isId(id) || (attempt !== undefined && (!/^[1-9]\d*$/.test(attempt) || !isId(Number(attempt)))) ||
      (value && match?.[2] && value !== match[2])) throw new Error(usage);
  return { id, attempt: attempt ? Number(attempt) : undefined };
}

async function ghGet(endpoint) {
  try {
    const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/' + repo + '/' + endpoint], {
      encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GH_DEBUG: '', GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' },
    });
    return stdout;
  } catch (error) {
    // gh's raw error can contain buffered log text and redirect URLs.
    if (error.code === 'ENOENT') throw new Error('GitHub CLI(gh)를 설치하고 다시 실행하세요.');
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('읽기 한도(8 MiB)를 초과했습니다.');
    const status = /\bHTTP ([45]\d\d)\b/.exec(error.stderr ?? '')?.[1];
    throw new Error(status ? 'GitHub HTTP ' + status : 'gh 접근 실패. gh auth status와 네트워크 연결을 확인하세요.');
  }
}

const label = value => (typeof value === 'string' ? stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 140) : '이름 미확인');

async function listJobs(get, run) {
  const jobs = [];
  const seen = new Set();
  for (let page = 1; ; page++) {
    const data = JSON.parse(await get('actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100&page=' + page));
    if (!Number.isSafeInteger(data.total_count) || !Array.isArray(data.jobs) || data.total_count < 0 || data.total_count > 2000) {
      throw new Error('작업 목록의 범위나 형식을 확인할 수 없습니다.');
    }
    for (const job of data.jobs) {
      if (!isId(job.id) || seen.has(job.id) || job.run_id !== run.id || job.run_attempt !== run.run_attempt) {
        throw new Error('작업과 실행 시도가 일치하지 않거나 작업 ID가 중복됐습니다.');
      }
      seen.add(job.id);
      jobs.push(job);
    }
    if (jobs.length === data.total_count) return jobs;
    if (jobs.length > data.total_count || data.jobs.length !== 100) throw new Error('작업 목록의 일부를 읽지 못했습니다.');
  }
}

function nextCheck(name) {
  if (/npm test|npm run verify|Verify and package Windows/i.test(name)) return '첫 실패 테스트와 스택을 확인하고, 같은 OS·Node·npm 조합에서 해당 테스트를 실행하세요.';
  if (/setup-node|npm ci/i.test(name)) return 'Node 설치와 npm 의존성 설치 중 어느 단계가 실패했는지 확인하고 잠금 파일과 npm 로그를 대조하세요.';
  if (/Electron binary|sandbox helper|Desktop smoke/i.test(name)) return 'Electron 배포 파일 다운로드, 체크섬, 실행 환경을 차례로 확인하세요.';
  if (/Chromium system libraries|Korean fonts/i.test(name)) return '시스템 패키지 저장소의 응답과 단계 시간 제한을 확인하세요.';
  if (/installer|wizard/i.test(name)) return '설치 마법사 검사 결과 JSON과 실제 설치 경로를 확인하세요.';
  if (/audit/i.test(name)) return 'npm audit의 패키지 경로와 수정 버전을 확인하세요.';
  if (/tag|version|checksums|metadata|publish/i.test(name)) return '릴리즈 가이드의 태그, 버전, 자산 및 해시 검사 결과를 대조하세요.';
  return '작업 링크를 열어 해당 단계의 첫 오류와 직전 출력을 확인하세요.';
}

function toolchain(log) {
  const group = /##\[group\]Environment details\r?\n([^#]{0,1600})##\[endgroup\]/.exec(log)?.[1];
  if (!group) return null;
  const node = /Z node: v(\d+\.\d+\.\d+)\s*$/m.exec(group)?.[1];
  const npm = /Z npm: (\d+\.\d+\.\d+)\s*$/m.exec(group)?.[1];
  return node && npm ? '실행 환경 · Node ' + node + ', npm ' + npm : null;
}

// GitHub stores step times in whole seconds. At a shared boundary, use the
// runner's command group to distinguish adjacent steps, or withhold the line.
function stepLog(step, siblings, log) {
  const from = Date.parse(step.started_at), until = Date.parse(step.completed_at);
  if (!Number.isFinite(from) || !Number.isFinite(until) || until < from) return [];
  const sharesStart = siblings.some(s => s.number < step.number && s.conclusion !== 'skipped' && Date.parse(s.completed_at) >= from);
  const sharesEnd = siblings.some(s => s.number > step.number && s.conclusion !== 'skipped' && Date.parse(s.started_at) <= until);
  const entries = [];
  for (const line of log.split('\n')) {
    if (line.length > 8192) continue;
    const stampEnd = line.indexOf('Z ');
    if (stampEnd < 19 || stampEnd > 29) continue;
    const time = Date.parse(line.slice(0, 19) + 'Z');
    if (time >= from && time <= until) entries.push({ time, text: stripVTControlCharacters(line.slice(stampEnd + 2)).trimEnd() });
  }
  if (!sharesStart && !sharesEnd) return entries.map(row => row.text);

  const command = ({
    'Audit development and runtime dependencies': 'Run npm audit --audit-level=moderate',
    'Dependency audit': 'Run npm audit --audit-level=moderate',
    'Ensure pinned Electron binary': 'Run node scripts/ensure-electron.mjs',
    'Inspect installer wizard readability': 'Run node scripts/check-installer-readability.mjs',
  })[step.name] ?? step.name;
  const header = '##[group]' + command;
  // Two identical command groups within the start second are ambiguous.
  const starts = entries.flatMap((row, i) => row.time === from && row.text === header ? [i] : []);
  const start = starts.length === 1 ? starts[0] : -1;
  const stop = entries.findIndex((row, i) => i > start && /^(?:##\[group\]Run |##\[error\]Process completed with exit code )/.test(row.text));
  return entries.filter((row, i) => {
    if (row.text.startsWith("##[error]The action '" + step.name + "' has timed out after ")) return true;
    if (!(row.time === from && sharesStart) && !(row.time === until && sharesEnd)) return true;
    return start !== -1 && i > start && (stop === -1 ? !sharesEnd : i < stop);
  }).map(row => row.text);
}

function auditEvidence(lines) {
  const report = lines.indexOf('# npm audit report');
  if (report === -1) return null;
  const advisories = new Set();
  let count;
  for (const line of lines.slice(report + 1)) {
    if (line.startsWith('##[group]Run ') || line.startsWith('##[error]')) break;
    const id = / - https:\/\/github\.com\/advisories\/(GHSA-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4}-[23456789cfghjmpqrvwx]{4})$/.exec(line)?.[1];
    if (id && advisories.size < 10) advisories.add(id);
    const summary = /^([1-9]\d{0,5}) (?:(?:low|moderate|high|critical) severity )?vulnerabilit(?:y|ies)(?: \(\d{1,6} (?:low|moderate|high|critical)(?:, \d{1,6} (?:low|moderate|high|critical)){0,3}\))?$/.exec(line);
    if (summary) count = summary[1];
  }
  if (!count && !advisories.size) return null;
  const details = [];
  if (count) details.push('취약점 ' + count + '건');
  if (advisories.size) details.push('확인된 권고 ' + [...advisories].join(', '));
  return 'npm audit 보고서 · ' + details.join(' · ') + '. 잠금 파일의 의존 경로와 수정 버전을 확인하세요.';
}

function stepEvidence(step, siblings, log) {
  const lines = stepLog(step, siblings, log);
  let tarError = false, nodeGyp = false, deserialize = false, workerError = false, electron504 = false, wizardPath = false;
  for (const line of lines) {
    if (line.startsWith("##[error]The action '" + step.name + "' has timed out after ")) {
      const minutes = /has timed out after (\d{1,4}) minutes?\./.exec(line)?.[1];
      if (minutes) return '단계 시간 제한 ' + minutes + '분에 도달했습니다. ' + nextCheck(step.name);
    }
    tarError ||= line.includes('TypeError: extract needs input or file');
    nodeGyp ||= /node-gyp[\\/]+lib[\\/]+install\.js/.test(line);
    deserialize ||= line.includes('Unable to deserialize cloned data');
    workerError ||= line.includes('ERR_TEST_FAILURE');
    electron504 ||= /\b504\b/.test(line) && /https:\/\/github\.com\/electron\/electron\/releases\/download\//i.test(line);
    wizardPath ||= line.includes('Owned wizard did not display the isolated destination');
  }
  if (/^(?:Audit development and runtime dependencies|Dependency audit|Run npm audit(?: --audit-level=(?:low|moderate|high|critical))?)$/.test(step.name)) return auditEvidence(lines);
  if (/npm test|npm run verify|Verify and package Windows/i.test(step.name)) {
    if (tarError && nodeGyp) return 'node-gyp의 헤더 압축 해제 중 tar 입력 오류가 기록됐습니다. scripts/prepare-node-gyp.mjs와 잠금 파일의 버전을 대조하세요.';
    if (deserialize && workerError) return 'Node 테스트 워커의 결과 역직렬화 오류가 기록됐습니다. 테스트 도구의 표준 출력과 진단 출력 분리를 확인하세요.';
  }
  if (/Electron binary|sandbox helper|Desktop smoke|Verify and package Windows|npm ci/i.test(step.name) && electron504) {
    return 'Electron 배포 파일 요청에서 HTTP 504가 기록됐습니다. 다운로드 경로와 재시도 결과를 확인하세요.';
  }
  if (/installer wizard/i.test(step.name) && wizardPath) return '설치 마법사에서 검사 대상 폴더를 확인하지 못했습니다. 설치 검사 결과와 폴더 선택 화면을 확인하세요.';
  return null;
}

function runtimeWarnings(text) {
  const found = new Set();
  for (const line of text.split('\n')) {
    if (!/Node\.js \d+ is deprecated.*following actions target Node\.js/i.test(line)) continue;
    const major = /Node\.js (\d{1,2}) is deprecated/i.exec(line)?.[1];
    if (!major) continue;
    for (const match of line.matchAll(/\bactions\/([a-z0-9-]+)@(v\d+(?:\.\d+){0,2}|[a-fA-F0-9]{40})(?=$|[\s,;)]|\.(?=\s|$))/g)) {
      found.add('actions/' + match[1] + '@' + match[2] + ' (Node ' + major + ')');
    }
  }
  return found;
}

function message(error) {
  if (error instanceof SyntaxError) return 'GitHub 응답을 해석할 수 없습니다.';
  return error.message;
}

export async function runDoctor(args, get = ghGet) {
  const lines = [];
  if (args.length === 1 && args[0] === '--help') return { code: 0, text: usage + '\nGitHub CLI로 읽기 전용 조회. 종료 코드: 0 성공, 1 완료된 비성공, 2 입력·조회 오류 또는 진행 중.' };
  try {
    const { id, attempt } = parseArgs(args);
    const endpoint = 'actions/runs/' + id;
    const run = JSON.parse(await get(attempt ? endpoint + '/attempts/' + attempt : endpoint));
    if (run.id !== id || !isId(run.run_attempt) || (attempt && run.run_attempt !== attempt) ||
        !/^[\da-f]{40}$/i.test(run.head_sha) || !['completed','in_progress','queued','requested','waiting','pending'].includes(run.status)) {
      throw new Error('실행 메타데이터를 확인할 수 없습니다.');
    }
    const url = web + id;
    lines.push(label(run.name) + ' · 실행 ' + id + ' · 시도 ' + run.run_attempt + ' · ' + run.head_sha,
      url + '/attempts/' + run.run_attempt);
    if (run.status !== 'completed') return { code: 2, text: [...lines, '아직 완료되지 않았습니다 (' + run.status + ').'].join('\n') };
    if (run.conclusion !== 'success' && !unsuccessful.has(run.conclusion)) throw new Error('완료된 실행의 결론을 확인할 수 없습니다.');
    lines.push('GitHub 실행 결과: ' + run.conclusion);
    const jobs = await listJobs(get, run);
    const warnings = new Map();
    let missingAnnotations = false;
    for (const job of jobs) {
      if (job.status !== 'completed' || (!unsuccessful.has(job.conclusion) && job.conclusion !== 'success')) throw new Error('완료된 작업 결과 일부를 확인할 수 없습니다.');
      const jobUrl = url + '/job/' + job.id;
      const addWarnings = text => { for (const warning of runtimeWarnings(text)) if (!warnings.has(warning)) warnings.set(warning, jobUrl); };
      // Warnings can occur on successful jobs. Avoid downloading their full logs.
      try {
        const annotations = JSON.parse(await get('check-runs/' + job.id + '/annotations?per_page=100'));
        if (!Array.isArray(annotations)) throw new Error();
        addWarnings(annotations.filter(a => a.annotation_level === 'warning').map(a => a.message).join('\n'));
        if (annotations.length === 100) missingAnnotations = true;
      } catch { missingAnnotations = true; }
      if (job.conclusion === 'success' || job.conclusion === 'skipped') continue;
      lines.push('', label(job.name) + ' · ' + job.conclusion, jobUrl);
      const steps = (job.steps ?? []).filter(s => ['failure', 'timed_out', 'cancelled', 'action_required'].includes(s.conclusion));
      if (!steps.length) { lines.push('실패 단계 기록 없음. 작업 상태와 실행 페이지를 확인하세요.'); continue; }
      let log;
      try {
        log = await get('actions/jobs/' + job.id + '/logs');
        const versions = toolchain(log);
        if (versions) lines.push(versions);
        addWarnings(log.split('\n').filter(line => line.includes('##[warning]')).join('\n'));
      }
      catch (error) { lines.push('작업 로그 조회 불가. ' + message(error)); }
      for (const step of steps) {
        lines.push('단계 ' + step.number + ' · ' + label(step.name) + ' (' + step.conclusion + ')');
        const evidence = log ? stepEvidence(step, job.steps, log) : null;
        lines.push(evidence ?? '원인 미확인. ' + nextCheck(step.name));
      }
    }
    if (!jobs.length) {
      lines.push('이 시도에 등록된 작업이 없습니다. 실행 페이지에서 시작 조건을 확인하세요.');
      if (run.conclusion === 'success') return { code: 2, text: lines.join('\n') };
    }
    for (const [warning, link] of warnings) lines.push('액션 런타임 경고 · ' + warning + '. 해당 액션의 지원 버전을 확인하세요. ' + link);
    if (missingAnnotations) lines.push('일부 작업의 경고 주석을 모두 확인하지 못했습니다.');
    return { code: run.conclusion === 'success' ? 0 : 1, text: lines.join('\n') };
  } catch (error) {
    return { code: 2, text: [...lines, message(error)].join('\n') };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runDoctor(process.argv.slice(2));
  console.log(result.text);
  process.exitCode = result.code;
}
