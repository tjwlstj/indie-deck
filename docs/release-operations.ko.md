# IndieDeck 릴리즈 운영 가이드

**새 안정 버전과 변경 기록을 `main`에 반영하면 CI 통과 후 정식 배포까지 진행될 수 있다.** 담당자가 버전을 정하고 `npm run release:plan`으로 공개 대상인지 먼저 확인한다. 통상적인 배포에서는 CI가 주석 태그도 만든다. 이미 공개한 버전을 유지한 푸시는 검사를 마친 뒤 배포를 건너뛴다.

## 어떤 실행을 확인할까

[CI 워크플로](../.github/workflows/ci.yml)는 `main` 푸시, `v*` 태그 푸시, 풀 리퀘스트, 주간 예약 실행에서 동작한다. 일반 배포를 추적할 때는 [Actions의 CI 실행 목록](https://github.com/tjwlstj/indie-deck/actions/workflows/ci.yml)에서 **병합 후 `main`에 실제로 반영된 SHA의 push 실행**을 고른다. 풀 리퀘스트, 예약 실행, 포크 저장소, 강제 푸시, 참조 삭제는 자동 배포 대상에서 제외한다. [GitHub Actions 실행 이벤트](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)

먼저 `candidate` 작업이 버전 정보를 검사한다. 배포가 허용된 푸시에서는 공개 대상인지도 확인한다. 이 작업을 통과하면 다음 검사를 진행한다.

| 검사 환경 | 확인할 내용 |
|---|---|
| Windows·Linux 각각 Node 22·24 | 의존성 설치, 빌드, 테스트, 오프라인 레지스트리 검사, Electron 시작 |
| Linux의 Node 24 | `npm audit --audit-level=moderate`와 실제 Chromium에서의 브라우저 확장 동작 |
| Windows의 Node 24 | 네이티브 모듈, 한국어·영어 데스크톱 동작과 비교 기록, `desktop:keys`, Windows 배포 파일 생성과 설치·제거 |

Windows 배포 파일은 한 번만 만든다. 같은 결과물로 패키지 내용과 업데이트 메타데이터, 설치 마법사, 게이밍 모드 시작, 비교 기록 보존과 보안 검사, 압축 해제본·포터블 실행, 격리된 폴더에 설치 후 실행·제거, 체크섬을 검사한다. 별도 작업인 `registry-freshness`는 고정된 구성 요소와 상류 릴리즈를 온라인으로 비교한다. 이 작업의 결과는 참고용이며 배포를 막지 않는다.

## 실패한 실행 조사

GitHub Actions에서 빨간 작업을 조사할 때는 **실패한 단계와 해당 시도의 로그**를 먼저 확인한다. `build (windows-latest, 24.x)`의 `24.x`는 검사 환경을 가리킨다. 같은 작업 안에서 Node 테스트, Electron 다운로드, Windows 설치 마법사가 각각 실패할 수 있다.

저장소 루트에서 Node.js 22.12 이상과 `gh`를 사용한다. `gh`는 IndieDeck Actions의 실행·작업·로그를 읽을 수 있게 로그인되어 있어야 한다. 다음은 같은 실행의 첫 실패와 재시도 결과를 비교하는 예다.

```powershell
gh run list --repo tjwlstj/indie-deck --limit 12
npm run release:doctor -- 44322293428 --attempt 1
npm run release:doctor -- 44322293428 --attempt 2
```

Actions 실행 페이지의 전체 URL도 입력할 수 있다. `--attempt`를 생략하면 최신 시도를 조회한다. 종료 코드 `0`은 선택한 시도의 성공, `1`은 실패나 취소 등 성공하지 못하고 끝난 실행, `2`는 입력·조회 오류 또는 진행 중이라 결과를 확정할 수 없는 경우다. 원본 로그가 만료되면 확인 가능한 실패 단계와 실행 링크를 기록하고 세부 원인은 미확인으로 남긴다.

| 관찰한 증상 | 다음에 확인할 것 |
|---|---|
| 성공한 작업에도 `Node.js 20 is deprecated` 경고가 있다 | 이전에는 결과 업로드용 `actions/upload-artifact@v4`가 경고를 냈다. 경고가 지목한 액션의 실행 환경을 확인하고, 프로젝트의 Node 버전은 `actions/setup-node` 단계 출력에서 확인한다. [경고가 있었던 성공 실행](https://github.com/tjwlstj/indie-deck/actions/runs/47355998701/job/145120555044) |
| `Run npm test`에서 `extract needs input or file`가 나온다 | `node-gyp`의 Electron 헤더 추출 호출과 잠금 파일의 `tar` 버전을 확인한다. `npm ci`의 `postinstall` 결과와 Windows 네이티브 모듈 컴파일·로드 검사로 수정 여부를 판단한다. [실패한 작업](https://github.com/tjwlstj/indie-deck/actions/runs/47352004923/job/145106589777) |
| `Audit development and runtime dependencies`에서 취약점이 보고된다 | 예시 실행의 Ubuntu·Node 24 작업은 `GHSA-c6wh-w8c3-cv3g`와 취약점 10건을 보고했다. 후보와 기준 `main` 커밋을 각각 깨끗한 체크아웃에서 같은 시점에 `npm ci` 후 `npm audit --audit-level=moderate`로 비교한다. `npm explain glob`으로 해당 패키지가 설치된 경로를 확인하고, `git diff <기준 SHA> <후보 SHA> -- package-lock.json`으로 잠금 파일 변경을 확인한다. [실패한 감사 단계](https://github.com/tjwlstj/indie-deck/actions/runs/47460403418/job/145484264242) |
| Node 22 테스트 워커가 `Unable to deserialize cloned data`로 끝난다 | 빌더의 진단 출력이 테스트 워커의 `stdout`을 사용하는지 본다. IndieDeck에서는 이 출력을 `stderr`로 옮긴 뒤 통과했다. [수정 커밋](https://github.com/tjwlstj/indie-deck/commit/8a5bc0743275633ddbf00b9c00184292ce93f337) |
| `Ensure pinned Electron binary`에서 공식 ZIP 요청이 HTTP 504로 끝나거나 Ubuntu의 Chromium·폰트 설치 시간이 초과된다 | 다른 운영체제·Node 조합의 같은 단계도 확인한다. 서비스가 회복되면 같은 커밋의 실패 작업을 재시도하고 두 시도를 비교한다. [다운로드 실패](https://github.com/tjwlstj/indie-deck/actions/runs/42468404415) · [재시도로 성공한 실행](https://github.com/tjwlstj/indie-deck/actions/runs/44322293428) |
| `Inspect installer wizard readability`에서 설치 경로·진행 표시 검사가 실패한다 | 해당 시도의 `installer-readability` 또는 `release-installer-readability` 아티팩트가 남아 있으면 `result.json`에서 관찰된 화면과 실패 메시지를 읽는다. [설치 경로 검사 실패](https://github.com/tjwlstj/indie-deck/actions/runs/47353548615/job/145111972024) |

재시도는 같은 커밋에서 외부 다운로드·러너 상태가 일시적으로 달라졌을 때 유용하다. 버전·체크섬 불일치나 같은 테스트의 결정적인 오류는 원인을 수정하고 새 커밋을 검사한다. 인계에는 **실행 링크, 시도 번호, 커밋 SHA, 실패한 작업·단계, 확인된 메시지, 재검사 결과**를 남긴다.

## 개발 중 오프라인 확인

`npm test`는 테스트 파일을 최대 3개씩 병렬 실행한다. 모드 복구 검사 하나에서도 여러 자식 프로세스를 실행하고 파일을 동기화하므로, 논리 프로세서 수에 맞춰 모든 파일을 동시에 실행하면 디스크와 프로세스 생성 부하가 커진다. 각 테스트 내부의 동시 실행 및 충돌 검사는 그대로 수행한다.

Windows 개발 환경에서 `npm run verify:offline`으로 [P0~P3 소스·CLI·한영 화면 검사](offline-verification.ko.md)를 실행할 수 있다. 실행 범위와 생략 사유는 결과 파일에서 확인한다. 이 명령은 원격 저장소를 조회하지 않는다. 배포 전 검사, CI, 실제 설치본과 공개 파일 검증은 그대로 진행한다.

## 배포 전 검사

런처의 다음 안정 버전 `X.Y.Z`를 정한다. 루트·core·cli·desktop `package.json` 버전과 `@indiedeck/core` 의존 버전, `package-lock.json`을 맞춘다. [변경 기록](../CHANGELOG.md)의 `## [Unreleased]` 바로 아래에 `## [X.Y.Z] - YYYY-MM-DD`를 최신 버전 항목으로 넣고 공개할 변경 사항을 작성한다. 브라우저 확장은 독립적으로 버전을 관리하며 Chromium·Firefox 매니페스트 두 개를 서로 맞춘다.

같은 버전의 제목은 한 번만 쓰고, 그 아래에 내용이 있는 목록 항목을 하나 이상 작성한다. 릴리즈 후보 커밋의 깨끗한 체크아웃에서 다음 명령을 실행한다. 한 명령이 실패하면 그 결과부터 조사한다.

```powershell
node --version
npm --version
$version = node -p "require('./package.json').version"
$tag = "v$version"
npm run release:check -- $tag
npm run release:plan
npm ci
npm audit --audit-level=moderate
npm run verify
git diff --check
```

`release:check`는 매니페스트·잠금 파일과 지정한 태그, 변경 기록의 버전이 일치하는지 검사한다. [`release:plan`](../scripts/release-gate.mjs)은 `gh`로 릴리즈를, `git ls-remote`로 원격 브랜치와 태그를 조회한다. 태그·초안·릴리즈를 만들거나 바꾸지 않는다. 로컬 브랜치에서 실행해도 원격 `main`의 최신 SHA를 가정한 미리보기이므로 실제 배포 시점에 푸시한 SHA를 다시 확인한다. `verify`는 빌드·테스트·레지스트리 검사를 실행한다.

| 미리보기 결과 | 의미 |
|---|---|
| `create` | 새 안정 버전에 주석 태그를 만들 예정이다. |
| `reuse` | 기존 주석 태그가 현재 원격 `main`과 같은 SHA를 가리킨다. |
| `published` | 이미 공개한 최신 안정 버전이다. 배포를 건너뛴다. |

## 자동 배포 추적

`npm run release:doctor -- <runid>`에는 목록에서 확인한 실행 번호를 넣는다.

```powershell
gh run list --repo tjwlstj/indie-deck --workflow ci.yml --branch main --event push --limit 5
$runId = Read-Host 'CI 실행 번호'
npm run release:doctor -- $runId
```

1. 배포 대상 버전이 네 가지 `build` 조합을 모두 통과하면 CI가 [재사용 워크플로](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)인 [release.yml](../.github/workflows/release.yml)을 `workflow_call`로 호출한다. 쓰기 권한이 있는 별도 `publish` 작업이 같은 실행의 `windows-release-<SHA>` 아티팩트에서 파일 다섯 개를 받아 `release:assets`로 다시 검증한다.
2. 새 안정 버전이 아직 공개되지 않았고 최신 변경 기록과 일치하는지, 검사한 SHA가 여전히 원격 `main`의 끝인지 확인한다. 조건을 충족하면 [주석 태그](https://docs.github.com/en/rest/git/tags) `vX.Y.Z`를 만들고 초안에 파일을 첨부한다. [저장소의 `GITHUB_TOKEN`으로 생성한 태그 푸시](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)는 별도 푸시 실행을 시작하지 않으므로 같은 CI 실행에서 게시 결과까지 확인한다.
3. 초안 파일의 이름·크기와 [GitHub가 제공하는 파일별 SHA-256 정보](https://docs.github.com/en/rest/releases/assets)를 검사한 파일과 대조한다. 공개 직전에 원격 `main`의 SHA와 태그, 초안 ID를 다시 확인한다. 모두 일치해야 초안을 [최신 정식 릴리즈](https://docs.github.com/en/rest/releases/releases)로 공개한다. 공개 후에도 최신 릴리즈를 조회해 같은 ID와 파일 다섯 개를 확인한다.

## 중단된 배포 복구

| 상황 | 조치 |
|---|---|
| 검사 중 원격 `main`이 이동함 | 새 끝 커밋의 CI 실행을 확인한다. 이전 SHA의 파일을 공개하지 않는다. |
| 같은 태그의 초안이나 사전 릴리즈가 있음 | 게시 작업이 중단된다. 태그·SHA·첨부 파일과 실패 로그를 대조하고 담당자와 충돌을 해결한 후 재시도한다. 기존 초안을 자동으로 덮어쓰지 않는다. |
| 별도 태그 푸시로 미공개 버전을 복구해야 함 | 런처 버전과 일치하는 주석 태그가 현재 원격 `main`과 정확히 같은 SHA를 가리켜야 한다. 이 푸시도 동일한 CI 검사를 통과해야 한다. 경량 태그나 과거 커밋을 가리키는 태그는 게시할 수 없다. |
| 마지막 최신 릴리즈 확인 단계가 실패함 | 공개 자체는 성공했을 수 있다. 재시도 전에 공개 여부와 파일부터 확인한다. |
| 이미 공개한 버전에 수정이 필요함 | 기존 릴리즈와 태그는 보존하고 새 패치 버전으로 배포한다. |

## 공개 파일 검증

아래 예시는 현재 체크아웃에서 정한 `$tag`를 사용한다. `latest` 결과가 `$tag`이고 `isDraft`, `isPrerelease`가 모두 `false`인지 확인한 다음, 새 임시 폴더에 그 태그의 공개 파일을 내려받는다.

```powershell
gh release view --repo tjwlstj/indie-deck --json tagName,isDraft,isPrerelease,url
$assetDir = Join-Path ([IO.Path]::GetTempPath()) ("indiedeck-{0}-{1}" -f $tag, [guid]::NewGuid().ToString('N'))
gh release download $tag --repo tjwlstj/indie-deck --dir $assetDir
if ($LASTEXITCODE -ne 0) { throw '릴리즈 파일 다운로드 실패' }
npm run release:assets -- $tag $assetDir
```

`release:assets`는 지정한 폴더의 Setup·Portable·Setup 블록맵·`latest.yml`을 `SHA256SUMS.txt`와 대조한다. 이어서 설치형 업데이트에 쓰는 `latest.yml`의 버전, 설치 파일명·크기·SHA-512가 실제 Setup 파일과 일치하는지 확인한다. Windows 게시자 서명은 `Get-AuthenticodeSignature`로 따로 확인한다. 실제 업데이트 성공을 기록할 때는 이전 설치형 런처에서 새 버전을 내려받고 재시작까지 완료한 버전 쌍을 남긴다. [실제 업그레이드 검증 절차](releasing.md#updater-verification-boundary)
