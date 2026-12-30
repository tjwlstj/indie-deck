# IndieDeck 기능 지도 · v0.1.33

2026-12-29에 [v0.1.33 소스](https://github.com/tjwlstj/indie-deck/tree/1b3cc48d72a700985f58c6be3b1275f53c8a372b)를 기준으로 정리했다. 아래 링크는 저장소 안에서 구현과 검사를 찾아가기 위한 경로다. 이후 작업과 비교할 때는 이 커밋의 파일을 기준으로 삼는다.

**구현**은 이 버전에서 사용자가 접근할 수 있는 동작, **선택 실험**은 별도 선택이나 특정 조합이 필요한 시험 기능, **계획**은 아직 제공하지 않는 동작을 뜻한다. 테스트 링크는 해당 동작을 어떤 조건으로 검증하는지 보여 준다. 이 지도 작성 과정에서는 실제 게임, 사용자 설정, 외부 계정에 접근하거나 테스트를 새로 실행하지 않았다.

## 어디에서 무엇을 결정하는가

- [공통 코어](../packages/core/src/index.ts)가 게임을 판별하고 설치 후보를 계산한다. [등록 정보](../packages/core/src/registry/index.ts)는 지원 대상과 제약을 정의한다. 등록된 항목 중에는 외부 도구나 수동 설치 안내도 있다.
- [CLI 명령표](../packages/cli/src/registry.ts)와 [명령 구현](../packages/cli/src/commands.ts)에서 라이브러리, 번역기, 모드, 등록 정보에 접근한다. 표의 명령은 `indiedeck` 뒤에 붙이는 하위 명령이다.
- [데스크톱 상세 화면](../packages/desktop/renderer/panels/index.js)이 선택지와 결과를 보여 준다. [Electron 메인 프로세스](../packages/desktop/src/main.ts)가 게임과 설치 계획을 다시 확인하고 [작업 상태](../packages/desktop/src/operations.ts)를 관리한다. 수동 설치본 정리와 키 보관함 등은 데스크톱 전용이다.

| 등록 파일 | v0.1.33 항목 수 | 수치의 의미 |
|---|---:|---|
| [엔진](../registry/engines.json) | 17 | 판별 규칙의 대상. Unity, Ren’Py, RPG Maker 계열, Unreal, Godot 및 실행 환경 등을 포함한다. |
| [로더](../registry/loaders.json) | 14 | 플러그인 호스트와 내장 방식 등을 구분한다. 일부는 감지 또는 수동 안내만 제공한다. |
| [번역기](../registry/translators.json) | 10 | 도구별 후보 정의. 버전과 설치 방식은 후보마다 다르다. |
| [호환성](../registry/compat.json) | 20 | 설치 차단, 경고, 설정 제안, 우선순위 등 판단 규칙이다. |
| [폰트](../registry/fonts.json) | 6 | Unity 버전별 TMP 번들 후보 수다. 실제 글자 표시 여부는 게임에서 확인해야 한다. |
| [설정 스키마](../registry/configs/) | 1 | 구조화된 설정 편집은 XUnity.AutoTranslator가 대상이다. |

## 현재 구현과 한계

| 사용자 동작 | 구현 범위와 판단 한계 | 근거 |
|---|---|---|
| 게임 찾기 · `scan`, `list`, `detect`, `info` | 폴더 단서로 엔진을 판별하고 Unity는 버전·Mono/IL2CPP 등을 조사한다. 빠른 검색, 드라이브별 탐색 한도와 이어 찾기, 즐겨찾기·정렬·중복 필터가 있다. 판별이 불확실한 항목은 설치 성공을 기대할 근거로 쓰지 않는다. | [판별](../packages/core/src/detect/index.ts) · [검색 검사](../packages/core/test/scan-discovery.test.ts) |
| 상태 확인 · `check`, `plan`, `registry check` | 디스크의 플러그인과 설치 기록을 대조한다. 버전, 백엔드, 아키텍처, 기존 로더에 맞는 계획과 차단 사유를 계산한다. 등록 정보 자체 검사와 온라인 버전 비교는 별도 동작이다. | [상태 증거](../packages/core/src/health/index.ts) · [계획 계산](../packages/core/src/resolve/index.ts) · [검사](../packages/core/test/resolve.test.ts) |
| 번역기 설치·제거 · `install`, `uninstall` | 명령행에서 `--dry-run`으로 계획을 확인할 수 있다. 실제 설치 시 변경 파일과 원본 백업 정보를 게임별로 기록한다. 제거 시 복원하지 못한 항목은 기록에 남긴다. | [설치·복원](../packages/core/src/install/apply.ts) · [오류 주입 검사](../packages/core/test/transaction.test.ts) |
| Unity 번역기 관리 | 관리본과 수동 복사본을 함께 정리하거나 수동 파일만 선택할 수 있다. 중첩 IPA, 사라진 로더의 기록, 공용 파일과 다른 모드의 소유권을 검사한다. 재설치와 정리 후 새 설치는 각각 미리보기를 거친다. 실행 중 오류의 복구 범위는 앱 강제 종료 후 재개까지 포함하지 않는다. | [작업](../packages/desktop/src/translator-maintenance.ts) · [기록 판정](../packages/desktop/src/translator-recovery.ts) · [혼합 설치 검사](../packages/core/test/translator-recovery.test.ts) |
| 번역 설정 · `config` | XUnity 버전별 키 매핑, 공급자 설정, 변경 전 비교, 주석과 미등록 키 보존, 저장 전 백업을 제공한다. 버전이 불명확하면 추정한 설정을 구분한다. 로더별 경로 문제는 아래 표를 참조한다. | [INI 처리](../packages/core/src/config/index.ts) · [설정 검사](../packages/core/test/config.test.ts) |
| DeepL 키 보관함 | Windows에서 별명 등록, 선택한 게임에서 가져오기, 적용할 게임과 번역 슬롯 검토가 가능하다. 기본 키 지정만으로 여러 게임에 키가 배포되지 않는다. 계정 인증 성공이나 잔여 사용량은 확인하지 않는다. | [게임 연동](../packages/desktop/src/deepl-game.ts) · [검사](../packages/core/test/deepl-game.test.ts) |
| 폰트 관리와 번역 파일 열기 | Unity의 TMP 폴백 추천·설치·기존 파일 연결을 지원한다. 제한된 BepInEx 실행 로그에서 폴백 로드 결과를 구분한다. RPG Maker MV/MZ, Ren’Py, Godot, Unreal은 노출된 폰트와 설정 단서를 살핀다. 번역 폴더와 생성 파일은 대상이 명확할 때 탐색기로 연다. | [엔진별 범위](font-engine-notes.ko.md) · [진단 검사](../packages/core/test/font-diagnostics.test.ts) · [출력 경로 검사](../packages/core/test/translation-files.test.ts) |
| 외부 MTool 연결 | Windows에서 RPG Maker MV/MZ·RGSS, Wolf RPG, Ren’Py, KiriKiri를 대상으로 기존 설치를 연결한다. 게임 경로 전달, 도구만 열기, 수동 안내가 가능하다. 도구 설치·업데이트와 외부에서 변경한 파일의 복구는 사용자가 관리한다. | [연결 조건](../packages/desktop/src/mtool.ts) · [모의 실행 검사](../packages/core/test/desktop-mtool.test.ts) |
| 모드 관리 · `mods` | 로더별 폴더와 등록 파일을 읽고 파일 추가, 켜기·끄기를 제공한다. 파일명 변경 또는 RPG Maker와 UE4SS 등의 등록 상태 변경을 사용한다. 의존성 자동 해결과 복수 프로필은 계획 단계다. | [모드 처리](../packages/core/src/mods/index.ts) · [형식 확장 검사](../packages/core/test/extensibility.test.ts) |
| 게임 압축파일 가져오기 | 지원하는 일반 ZIP을 새 위치에 설치하고 버전을 나란히 보관한다. 제품 연결과 활성 버전 선택은 사용자가 결정한다. 관리 ZIP 설치에는 중단 복구용 작업 기록이 있다. 7z·RAR은 게임 가져오기에서 형식만 식별한다. | [압축 처리](../packages/desktop/src/game-archives.ts) · [버전 관리](../packages/desktop/src/game-installations.ts) · [검사](../packages/core/test/game-installations.test.ts) |
| 스토어·대표 이미지·브라우저 확장 | 공식 페이지나 지원 클라이언트를 열고 사용자가 고른 상품 링크와 대표 이미지를 연결한다. 브라우저 확장 0.3.0은 독립 버전이다. 링크 연결만으로 로그인·소유권·다운로드 완료를 판정하지 않는다. | [연동 범위](browser-store-integration.md) · [확장 선언](../extensions/browser-companion/manifest.json) · [연결 검사](../packages/core/test/store-connections.test.ts) |
| 게임 모드·실행 전 검사 | 전체 화면에서 키보드와 표준 게임패드로 이동한다. 런처가 직접 시작한 자식 프로세스의 중복 실행을 막는다. 외부 프로세스로 넘긴 뒤의 세션은 추적하지 못한다. Windows Defender 검사 가능 여부와 결과를 구분한다. | [실행 세션](../packages/desktop/src/owned-game-sessions.ts) · [실행 정책](../packages/desktop/src/security-launch-policy.ts) · [검사](../packages/core/test/desktop-security.test.ts) |
| 런처 업데이트 | 설치형에서 새 버전을 확인하고 사용자가 다운로드와 재시작을 선택한다. 포터블과 개발 환경은 수동으로 업데이트한다. 이 절차는 게임, 번역기, 외부 도구를 함께 업데이트하지 않는다. | [업데이트 처리](../packages/desktop/src/launcher-updates.ts) · [상태 검사](../packages/core/test/launcher-updates.test.ts) |

## 설정 경로가 어긋나는 지점

v0.1.33의 [설정 편집기](https://github.com/tjwlstj/indie-deck/blob/1b3cc48d72a700985f58c6be3b1275f53c8a372b/packages/core/src/config/index.ts#L101-L121)는 감지한 설치 방식의 후보를 우선한 뒤 다른 방식까지 포함해 처음 찾은 파일을 선택한다. [설치 계획](https://github.com/tjwlstj/indie-deck/blob/1b3cc48d72a700985f58c6be3b1275f53c8a372b/packages/core/src/resolve/index.ts#L485-L497)은 해당 방식의 첫 번째 설정 후보를 쓴다. [번역 파일 탐색기](https://github.com/tjwlstj/indie-deck/blob/1b3cc48d72a700985f58c6be3b1275f53c8a372b/packages/desktop/src/translation-files.ts#L29-L35)는 별도 경로표를 쓴다.

| 설치 방식 | [v0.1.33 설정 스키마](https://github.com/tjwlstj/indie-deck/blob/1b3cc48d72a700985f58c6be3b1275f53c8a372b/registry/configs/xunity-autotranslator.json) | 번역 파일 탐색기가 참조하는 INI |
|---|---|---|
| BepInEx · Mono/IL2CPP | `BepInEx/config/AutoTranslatorConfig.ini` | 동일 |
| MelonMod · Mono/IL2CPP | `UserData/AutoTranslatorConfig.ini` | `AutoTranslator/Config.ini` |
| IPA | `UserData/AutoTranslatorConfig.ini` | `Plugins/AutoTranslatorConfig.ini` |
| ReiPatcher | `AutoTranslator/Config.ini` | 동일 |
| UnityInjector | `UnityInjector/Config/AutoTranslatorConfig.ini` | `UnityInjector/Config/AutoTranslatorPlugin.ini` |

이 표는 런처 내부의 참조 경로를 비교한다. 실제 게임에서 무슨 파일을 읽었는지 보여 주는 실행 기록은 아니다. 예를 들어 MelonMod와 ReiPatcher의 번역 파일 탐색 경로가 겹친다. 번역기 제거 뒤에도 INI가 남을 수 있으므로 파일 존재만으로 활성 로더를 정하거나 키를 옮기면 다른 설정을 변경할 수 있다.

## 데이터와 확인 범위

| 위치·경계 | 보관하거나 전달하는 정보 | 검토 시 주의점 |
|---|---|---|
| [런처 데이터 폴더](../packages/core/src/install/download.ts) | 기본 `~/.indiedeck`, 환경 변수 `INDIEDECK_HOME`으로 분리 가능. `config.json`, `library.json`, 설치 목록과 캐시 등을 보관한다. | 게임 경로와 설치 정보가 담길 수 있다. 외부 공유용 자료에는 합성 게임 경로를 쓴다. |
| [게임별 작업 기록](launcher-ux-guide.md) | 게임 안의 `.indiedeck/receipts`와 `.indiedeck/backups`에 설치 항목과 변경 전 데이터가 남는다. | 게임 INI와 백업 원본에는 평문 API 키가 남을 수 있다. 설정 화면의 마스킹은 원본을 지우지 않는다. |
| [보관함](deepl-library.ko.md)과 [설정 비교 기록](../packages/desktop/src/translation-config-history.ts) | Windows 보관함은 Electron `safeStorage`로 암호화한다. 비교 기록은 비밀값을 제외한 제한된 항목만 저장한다. | 보관함 삭제는 다른 파일의 사본이나 공급자 계정의 키를 폐기하지 않는다. CLI의 명시적 비밀 표시 옵션을 공유 로그에 사용하지 않는다. |
| [다운로드](../packages/core/src/install/download.ts)와 [외부 연동](store-install-update-plan.md) | 등록 패키지, 버전 대조, 스토어 검색, 업데이트는 네트워크를 사용할 수 있다. 외부 도구에는 선택한 게임 경로를 전달할 수 있다. | 고정 해시가 있는 다운로드와 해시를 계산만 한 경우를 구분한다. 외부 도구의 네트워크 사용과 번역 비용은 해당 도구의 설정에 달려 있다. |

## 선택 실험과 남은 계획

- **선택 실험** · [XUnity 5.6.4](xunity-564.ko.md)는 특정 Unity 6 IL2CPP와 BepInEx 조합에서 시스템 폰트를 시험하기 위한 선택지다. 이 버전의 기본 권장은 5.6.1이다. [GOG 대표 이미지 검색](../packages/desktop/src/gog-search-authority.ts)도 실험 범위다.
- **계획** · [기존 로드맵](roadmap.md)에 남은 항목은 로더 자체의 설정 스키마, 번역기 작업의 강제 종료 후 복구, Windows Hello 확인, 로컬 번역 중계·캐시·용어집, 모드 의존성·프로필, 게임 버전 간 저장 데이터 이전 등이다. [등록된 OCR 도구](../registry/translators.json)인 MORT와 LunaTranslator는 외부 프로그램이다.
- **검증 범위** · [데스크톱 흐름 검사](../scripts/check-desktop-flow.mjs), [키 보관함 검사](../scripts/check-desktop-keys.mjs), [설치 동작 검사](../scripts/check-installer-lifecycle.ps1)는 각기 다른 경계를 다룬다. 실제 게임의 번역 품질, 글리프 표시, 외부 도구의 처리 완료는 게임별 확인이 필요하다.
