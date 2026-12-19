# Unity 6의 TextMesh Pro 글꼴 문제와 선택형 XUnity 5.6.4

일반 설치와 업데이트 권장은 **5.6.1**을 유지한다. Unity 6 IL2CPP 게임에서 TextMesh Pro(TMP) 글꼴 번들 로딩에 실패했을 때 시스템 글꼴을 시험할 수 있도록 5.6.4를 선택지로 제공한다. 5.6.4를 선택해도 시스템 글꼴이 자동으로 지정되지는 않는다.

## 적용 범위

- 지원 조합은 Unity `6000.x`와 IL2CPP, Windows x86 또는 x64, BepInEx 6 IL2CPP용 XUnity 패키지다. 로더가 없으면 기존 로더 선택 규칙을 적용한다. 다른 로더가 있거나 여러 로더가 감지되면 이 선택지는 제외한다.
- 신규 설치에서는 5.6.4를 명시적으로 선택해야 한다. 설치된 5.6.1은 자동으로 바뀌지 않는다. 5.6.4 또는 5.6.4.0이 감지되면 일반 재설치도 5.6.4를 유지한다. 이후 호환 조건이 맞지 않으면 일반 재설치 계획 생성을 중단한다.
- 다른 변형과 미등록 버전에 대한 기존 보호를 유지한다. 5.6.1 전용 잔여 파일 교체 규칙도 확대하지 않는다. 5.6.4의 등록으로 기존 TMP 번들 목록이나 그 다운로드 출처는 바뀌지 않는다.

## 5.6.1을 사용 중이라면

1. 게임 상세의 **폰트 관리**에서 추천 번들이 연결되어 있고 최근 실행에서 로딩에 실패했는지 확인한다. 번역 대상이 한국어이고 TMP가 감지됐으며 전체 TMP 글꼴 덮어쓰기가 꺼져 있어야 한다. 런처는 설정과 플러그인의 경로, Windows의 맑은 고딕 파일, 번들 파일 상태와 재설치 가능 여부도 검사한다.
2. **XUnity 5.6.4 변경안 보기**를 누르면 백업 및 교체할 파일을 검토할 수 있다. 미리보기 단계에서는 파일이 바뀌지 않는다. 진행하려면 대상 버전이 5.6.4인지 확인한 뒤 재설치를 승인한다. 일반 재설치만 선택하면 기존 5.6.1을 유지한다.
3. 교체가 끝나도 기존 폰트 파일과 설정은 유지된다. 5.6.4가 다시 감지된 뒤 **맑은 고딕 변경안 보기**에서 폴백 변경 초안을 확인하고 저장한다. 저장 전에는 기존 폴백을 계속 사용한다.

## 글꼴 로딩 순서

[공식 5.6.4 릴리스](https://github.com/bbepis/XUnity.AutoTranslator/releases/tag/v5.6.4)는 오래된 TMP에서 시스템 글꼴을 이용하는 경로를 보강했다. [해당 버전의 FontHelper.cs](https://github.com/bbepis/XUnity.AutoTranslator/blob/bf294dcb991dbad8b6ca69165be2ffc5f32483d2/src/XUnity.AutoTranslator.Plugin.Core/Fonts/FontHelper.cs#L15-L184)를 보면 다음 순서로 처리한다.

1. `Behaviour.FallbackFontTextMeshPro` 값과 같은 이름의 파일이 게임 루트에 있으면 번들 로딩을 시도한다. 이 파일을 읽는 데 실패해도 시스템 글꼴로 자동 전환하지 않는다.
2. 파일이 없으면 Unity가 반환한 운영체제 글꼴 목록에서 이름이 정확히 일치하는 항목을 찾는다. 일치하면 TMP의 시스템 글꼴 API를 시도하고, 필요할 경우 Unity의 동적 글꼴을 통해 TMP 글꼴을 생성한다.
3. 이 경로에서 글꼴을 얻지 못하면 게임의 내부 리소스도 조회한다. [IL2CPP 예외 처리 경로](https://github.com/bbepis/XUnity.AutoTranslator/blob/bf294dcb991dbad8b6ca69165be2ffc5f32483d2/src/XUnity.AutoTranslator.Plugin.Core/Fonts/FontCache.cs#L64-L94)는 별도로 동작한다.

게임마다 포함된 API와 지원 글자가 다르다. 적용 후 게임을 다시 시작하고 [폰트 진단](font-engine-notes.ko.md)에서 최신 실행 기록을 확인한 다음, 문제가 있던 화면의 한글을 확인한다. 번들 로딩 오류 자체가 해결된다고 보장할 수 없다.

## 배포 파일과 재검증

[공식 릴리스 메타데이터](https://api.github.com/repos/bbepis/XUnity.AutoTranslator/releases/tags/v5.6.4)에 등록된 `XUnity.AutoTranslator-BepInEx-IL2CPP-5.6.4.zip`의 크기는 764,228바이트다. 다운로드한 ZIP의 크기와 SHA-256을 대조한 뒤 DLL의 어셈블리 메타데이터를 읽었다. 아래 DLL 경로의 기준은 `BepInEx/plugins/XUnity.AutoTranslator/`다.

| 파일 | 버전 | SHA-256 |
| --- | --- | --- |
| ZIP 전체 | v5.6.4 | `0f3419c7c68bb0aa664bb594efeae15ad7c557e912f9d079f59d184282e7af6d` |
| `XUnity.AutoTranslator.Plugin.Core.dll` | 5.6.4.0 | `87b7cfb5d3dc5479e670249c8efef7b2d3497fff2219697a2b216916dae4aec9` |
| `XUnity.AutoTranslator.Plugin.BepInEx-IL2CPP.dll` | 5.6.4.0 | `bc581342c73cf3170b50d4987b0e2d6be8010b2c6e67e65a7664272962f50bea` |

설치 계획은 ZIP 전체의 크기와 SHA-256을 고정한다. 두 DLL의 해시는 회귀 테스트에서 확인한다. 공식 ZIP을 아래 경로에 준비하면 임시 폴더에서 일반 설치, 정리 후 설치, 재감지, 설정 및 폰트 검사, 재설치와 제거를 재현할 수 있다. 테스트는 네트워크 응답을 모의하고 게임이나 ZIP 안의 프로그램을 실행하지 않는다.

```powershell
npm run build
$env:INDIEDECK_XUNITY_564_FIXTURE = (Resolve-Path -LiteralPath 'out\xunity-564-check\XUnity.AutoTranslator-BepInEx-IL2CPP-5.6.4.zip').Path
node --experimental-strip-types --test packages/core/test/xunity-564.test.ts
```

교체 테스트는 번역기와 폰트를 함께 설치한 경우와 폰트만 따로 추가한 경우를 구분한다. 임시 폴더에 기존 폰트 번들의 모형과 설치 기록을 만들고, 교체 전 백업의 해시와 5.6.4 교체 및 일반 재설치 뒤의 설정·폰트·로더 바이트를 비교한다. 이 검사는 게임 안의 글꼴 출력을 검증하지 않는다.

기본 테스트는 5.6.1 DLL의 버전 정보를 모의한다. [공식 5.6.1 릴리스](https://github.com/bbepis/XUnity.AutoTranslator/releases/tag/v5.6.1)의 `XUnity.AutoTranslator-BepInEx-IL2CPP-5.6.1.zip`도 준비했다면 위 테스트 명령을 실행하기 전에 `INDIEDECK_XUNITY_561_IL2CPP_FIXTURE` 환경 변수에 해당 ZIP의 절대 경로를 지정한다. 이 경우 SHA-256이 `9d6b26e9d4957459bdb64b6d4852edb39cd5e8d31c28e0a157cefd6510ada811`과 일치해야 하며, 교체 전후 모두 공식 ZIP을 사용한다.
