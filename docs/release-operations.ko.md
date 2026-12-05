# IndieDeck 릴리즈 운영 가이드

GitHub Actions에서 빨간 작업을 조사할 때는 **실패한 단계와 해당 시도의 로그**를 먼저 확인한다. `build (windows-latest, 24.x)`의 `24.x`는 검사 환경을 가리킨다. 같은 작업 안에서 Node 테스트, Electron 다운로드, Windows 설치 마법사가 각각 실패할 수 있다.

## 실패한 실행 조사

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

## 배포 전 검사

런처의 루트·core·cli·desktop `package.json` 버전과 `@indiedeck/core` 의존 버전, `package-lock.json`을 맞춘다. `CHANGELOG.md`에는 배포할 버전의 `## [X.Y.Z]` 항목을 작성한다. 브라우저 확장은 독립적으로 버전을 관리하며 Chromium·Firefox 매니페스트 두 개를 서로 맞춘다.

릴리즈 후보 커밋의 깨끗한 체크아웃에서 다음 명령을 실행한다. 한 명령이 실패하면 그 결과부터 조사한다.

```powershell
node --version
npm --version
npm ci
$version = node -p "require('./package.json').version"
$tag = "v$version"
npm run release:check -- $tag
npm audit --audit-level=moderate
npm run verify
git diff --check
```

`release:check`는 브랜치에서 매니페스트와 잠금 파일을 확인하고, 태그를 명시하거나 태그 워크플로에서 실행하면 예상 버전과 변경 기록 항목까지 확인한다. `verify`는 빌드·테스트·레지스트리 검사를 실행한다. Windows 24.x CI는 실제 배포 파일의 체크섬을 검증하고, 설치·제거, 네이티브 모듈, 한국어·영어 Electron 실행을 확인한다.

## 태그와 공개

1. 릴리즈 후보가 `main`에 반영되면 `gh run list --repo tjwlstj/indie-deck --workflow ci.yml --branch main --event push --commit <전체 SHA>`에서 그 커밋의 성공을 확인한다. [main CI](https://github.com/tjwlstj/indie-deck/actions/workflows/ci.yml)
2. 검증한 SHA에 주석 태그 `vX.Y.Z`를 만들어 푸시한다. `Release` 워크플로가 태그의 종류, `main`에 포함된 커밋인지 여부, 버전을 확인한다. 명령 예시는 [태그 생성 절차](releasing.md#2-tag-the-verified-commit)에 있다.
3. 같은 SHA의 `Release` 실행에서 Windows/Linux × Node 22/24 검사와 `windows-release` 작업을 확인한다. Windows 작업이 패키징·설치 검사, 체크섬 생성과 파일 검증을 거쳐 다섯 파일을 초안에 첨부하고 공개한다. [Release 워크플로](https://github.com/tjwlstj/indie-deck/actions/workflows/release.yml)
4. 공개 도중 실패하면 태그와 같은 이름의 초안이 남았는지 먼저 확인한다. 기존 초안이 있으면 `Publish GitHub Release`를 바로 재실행해도 같은 이름이 충돌할 수 있다. 공개된 버전의 수정은 새 패치 버전으로 배포한다. [초안 복구 절차](releasing.md#3-what-the-workflow-publishes)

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
