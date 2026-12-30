# Changelog

All notable changes to IndieDeck are documented here. Versions follow Semantic
Versioning while the project is pre-1.0.

## [Unreleased]

## [0.1.34] - 2026-12-30

Unity 번역기 설정이 여러 곳에 있으면 이번에 사용할 파일을 선택할 수 있습니다. 모드 설치나 제거가 중단된 경우에는 게임 상세에서 남은 파일과 복구 가능한 작업을 확인하세요.

### Unity 번역기와 설정 복구

- 게임 상세의 **XUnity 설정 경로**와 CLI `config <게임> --paths`에서 로더별 플러그인과 설정 파일의 위치를 검토할 수 있어요. 설정 내용과 인증 키는 경로 검사에 포함하지 않습니다.
- MelonLoader·IPA의 기존 런처 경로, 여러 파일의 충돌, 삭제 후 남은 설정, 접근할 수 없는 경로를 구분합니다. 기존 설정 파일을 자동 이전하지 않습니다.
- MelonLoader와 IPA의 기본 설정 위치를 바로잡았습니다. 기존 INI를 유지하고 재설치 파일 목록에 새로 포함하지 않습니다.
- XUnity 설정이 여러 개면 **XUnity 설정 경로**에서 이번에 편집할 로더와 파일을 고를 수 있어요. 저장 전에 변경 내용과 그대로 둘 파일을 확인합니다. CLI에서는 `--select-host`를 사용합니다. 충돌 중에는 키 적용과 폰트 연결을 보류합니다.
- Unity 번역기 정리·재설치·수동 설치본 제거·새 설치 전에 기존 설정 파일을 표시합니다. 검토한 설정 파일이나 설치 기록이 달라지면 작업을 멈추고 다시 확인합니다.
- BepInEx와 MelonLoader가 함께 있고 설치 기록으로 대상을 확정할 수 없을 때 **재설치에 사용할 로더 선택**에서 정리와 재설치를 함께 검토할 수 있어요. 공용 파일이 충돌하는 후보는 이유를 표시하고 선택을 막습니다.
- 재설치 실패 후 다른 프로그램이 이미 바꾼 파일은 보존하고 복구하지 못한 경로와 백업을 남깁니다. 완료된 작업의 카드에는 진행 중 문구가 남지 않습니다.
- **이전 설정과 차이 보기**와 CLI `config <게임> --compare-paths`에서 공개 옵션의 이름과 차이 여부를 검토할 수 있습니다. 키와 설정값은 옮기지 않습니다.
- 데스크톱에서 변경 내용을 미리 봐야 저장할 수 있습니다. 미리보기 이후 플러그인·설정·설치 기록이 바뀌면 다시 확인합니다. 저장이 중단되거나 복구가 실패하면 다음 실행에서 확인할 수 있게 기록을 남깁니다.
- 저장이 중단되면 **설정 파일과 백업 확인** 또는 CLI `config <게임> --check-recovery`로 두 파일의 일치 여부와 누락 상태를 확인할 수 있습니다. 복구 중 외부 편집이나 백업 변경이 감지되면 덮어쓰기를 멈춥니다.
- 새 저장 기록을 원래 런처 프로필과 대조해, 저장 작업이 끝난 경우에만 **현재 설정 유지** 또는 **백업으로 복구**를 선택할 수 있습니다. 복원 전 파일은 별도로 보관하며 한글이나 줄바꿈이 중간에서 끊겨도 그대로 남깁니다. 예전 기록과 검증되지 않은 사본은 진단만 제공합니다.

### 번역 메모리와 선택형 도구

- 게임 상세에 **번역 메모리**를 추가했습니다. 문장별 번역을 게임·언어쌍·제공자·모델별로 저장하고 검색할 수 있어요. 같은 게임의 같은 언어쌍에서는 용어집을 공유합니다. 용어를 바꾸기 전에 지워질 번역 건수를 표시합니다.
- CLI `memory`와 런처가 같은 로컬 저장소를 사용합니다. 다른 창이나 CLI에서 먼저 저장한 내용이 있으면 변경을 멈춥니다. 번역문과 용어집은 평문으로 저장되며 게임 파일에 적용되지 않습니다.
- **설정 → 로컬 번역 서비스**에서 실행 중인 Ollama와 llama.cpp의 요청 주소를 미리 보고 응답 형식을 점검할 수 있어요. CLI는 `local-service`로 미리 보고 `--check`로 한 번 점검합니다. 원문과 인증 정보를 보내지 않으며 게임 설정을 바꾸지 않습니다.
- **설정 → 로컬 번역 서비스 → 이 PC의 서버 프로그램 실행**에서 설치된 Ollama 또는 llama.cpp의 실행 내용을 확인한 뒤 시작할 수 있어요. 실행 준비 중 취소할 수 있으며, 이번에 IndieDeck이 실행한 서버만 소유권을 다시 확인해 중지합니다. CLI `service-launch`는 미리보기 전용입니다.
- 게임 상세의 **화면 번역 도구 연결**에서 설치한 MORT와 LunaTranslator를 게임별로 연결하거나 한 번 열 수 있습니다. 연결을 저장해도 자동으로 실행되지 않습니다. 실행 전 파일을 재확인하고, 이번 런처가 직접 시작한 도구만 종료할 수 있습니다. CLI `ocr-launch`는 미리보기 전용입니다.

### 모드 프로필과 로더 선택

- 게임별로 모드 구성을 저장하고 현재 상태와 비교할 수 있습니다. 게임 파일을 바꾸지 않고 로더 누락, 켜짐 상태, 파일과 설치 기록의 변화를 확인합니다.
- 프로필을 비교할 때 **전환 미리보기**에서 설치 기록과 파일을 확인한 모드만 바꾸면 어떤 문제가 남는지 볼 수 있습니다. 직접 설치한 모드나 확인이 부족한 파일을 유지하는 이유도 표시합니다. 미리보기는 게임 파일을 변경하지 않습니다.
- 모드 프로필에서 GDWeave와 BepInEx 5의 의존성을 검사합니다. 현재 구성과 저장한 켜짐 상태를 비교해 누락·비활성·버전 부족·순환·명시적 충돌을 표시합니다. 읽을 수 없는 항목은 미확인으로 구분합니다.
- BepInEx 5 폴더 모드를 끌 때 로더가 계속 DLL을 찾을 수 있던 문제를 수정했습니다. 이제 폴더를 `BepInEx/plugins.disabled`로 옮기고 다시 켜면 원래 이름으로 복원합니다.
- 모드 프로필에서 확인한 후보를 한꺼번에 전환할 수 있습니다. 켤 모드의 보안 검사와 후보 파일 백업을 거치며, 중간에 종료되면 다음 검토 때 이동된 파일만 원래 위치로 복구할 수 있습니다. 직접 설치한 모드와 소유권을 확인할 수 없는 파일은 유지합니다.
- 모드 설치 위치가 여러 곳이면 로더와 폴더를 선택합니다. 다른 설치 기록과 겹치는 파일은 차단하고, 기존 파일을 덮어쓸 때 데스크톱에서 먼저 확인합니다. CLI에서는 `mods add --dry-run`으로 경로를 확인할 수 있습니다.
- BepInEx와 MelonLoader에 같은 이름의 모드가 있을 때 선택한 행과 다른 파일을 전환할 수 있던 문제를 수정했습니다. CLI에서는 `mods list`에서 확인한 `--loader <id>`로 구분합니다. 대상을 확인하지 못하거나 활성·비활성 파일이 충돌하면 변경을 중단합니다.
- 모드 추가 시 같은 이름의 설치 기록이 있으면 기존 기록을 보존하고 중단합니다. 설치 도중 기록 저장이 실패하면 방금 설치한 파일과 등록 정보도 함께 복구합니다.
- GDWeave에서 꺼 둔 모드를 다시 목록에 표시합니다. RPG Maker와 UE4SS의 중복 등록 항목이나 검사 중 변경된 설정은 전환하지 않습니다.
- BepInEx·MelonLoader의 단일 DLL과 BepInEx 5·GDWeave 폴더 모드를 제거할 때 꺼진 파일도 확인합니다. 양쪽에 파일이 있거나 기록과 다르면 파일과 영수증을 보존합니다. 덮어쓴 원본은 백업 해시가 일치해야 자동으로 복원합니다.

### 중단된 모드 설치 복구

- BepInEx와 MelonLoader에 모드 DLL 하나를 처음 추가할 때도 파일과 설치 기록을 모두 작성한 뒤 각각 정식 이름을 붙입니다. 작업이 중단되면 **완료되지 않은 모드 설치**에서 DLL의 임시 이름을 정리하거나 누락된 설치 기록을 저장할 수 있습니다. 새 설치에는 원본 복원 버튼이 표시되지 않습니다.
- 설치 직후 비활성 DLL이 생기거나 다른 파일이 같은 자리를 차지하면 설치 완료를 보류합니다. 설치 도중 만든 파일만 되돌리고 다른 파일이나 확인되지 않은 사본은 유지합니다.
- 기존 모드 DLL을 교체할 때 설치 기록을 임시 파일에서 완성한 뒤 최종 이름으로 연결합니다. 중단으로 이름이 두 개 남았다면 모드 화면의 **임시 이름 정리**에서 검증된 임시 이름만 제거할 수 있습니다. 하드 링크를 만들지 못하면 기존 기록을 덮어쓰지 않고 설치를 중단합니다.
- 기존 BepInEx·MelonLoader 모드 DLL을 교체하다 중단된 경우 모드 화면과 `mods installations`에서 진행 상태를 확인할 수 있습니다. 설치 기록을 마무리하거나 검사한 원본으로 복원하기 전에 사용자 승인을 받습니다. 파일이나 기록이 불확실하면 사본을 보존하며 해당 변경을 보류합니다.
- 두 런처가 같은 모드 파일이나 설치 기록, 플러그인 목록을 동시에 바꾸려 하면 한쪽 변경을 보류합니다. 다른 작업을 마치고 목록을 새로고침한 뒤 다시 시도할 수 있습니다.
- 기존 BepInEx·MelonLoader DLL을 단일 파일로 덮어쓸 때는 새 파일을 완전히 쓰고 검증한 뒤 교체합니다. 설치 완료 전에는 모드 파일, 원본 백업과 설치 기록을 다시 대조합니다.

### 안전한 제거와 원본 복원

- 폰트·로더·번역기를 함께 제거할 때 설치 기록과 백업, 진행 중인 작업을 매 단계 다시 확인합니다. 폰트가 바꾼 설정은 원래 번역기 기록과 대조해 제거 순서대로 미리 보여 줍니다. 사용자가 수정한 파일이나 출처를 확인할 수 없는 백업이 있으면 첫 변경 전에 멈춥니다.
- 제거 도중 일부 파일만 처리되면 화면과 제거 로그에서 지운 파일, 되돌린 원본, 남겨 둔 설정과 백업을 구분합니다. 새 로더와 번역기를 설치할 때 기존 파일과 백업의 해시를 대조하고 설치 기록에 남겨 재시도 시 원본을 다시 쓰지 않습니다.
- 모드를 여러 개 제거할 때 선택한 모드의 파일과 백업, 다른 설치 기록과의 충돌을 먼저 확인합니다. 뒤쪽 모드에서 문제가 발견되면 앞쪽 모드도 그대로 둡니다. 실행 중에 중단되면 완료한 항목, 중단된 항목과 아직 시도하지 않은 항목을 구분해 보여 줍니다.
- `uninstall --dry-run`과 데스크톱 전체 제거에서 같은 모드 검사를 사용합니다. CLI는 알 수 없거나 중복된 옵션을 거부해 미리보기 옵션의 오타로 파일이 삭제되는 일을 막습니다.
- 폰트 제거 중 설정 파일 교체가 일시적으로 거부되면 기존 설정·백업·임시 파일과 설치 기록을 확인하고 최대 세 번 더 시도합니다. 파일이 교체되거나 내용이 바뀌면 중단합니다.
- 새 모드 제거 작업이 중단되면 게임 상세의 **모드 제거 진행 기록**과 CLI `mods recovery`에서 현재 파일, 설치 기록, 사본을 대조합니다. 제거 전, 파일 변경 중, 설치 기록이 남은 상태, 정리 단계, 확인 불가를 구분합니다. 진행 기록이 남아 있으면 추가 모드 제거를 중단합니다. 검토만으로 복원하거나 삭제하지 않습니다.
- 진행 기록 없이 남은 폴더는 **모드 제거 사본**에서 사본 후보 수, 빈 폴더, 확인하지 못한 경로로 구분합니다. 이때는 사본 내용을 읽지 않습니다.
- 모드 제거가 중단되면 추가한 파일과 덮어쓴 파일을 제거 직전의 내용과 활성·비활성 위치로 되돌립니다. 새 파일이나 폴더가 복구를 막으면 그대로 보존하고, 화면과 CLI에 확인할 경로와 검증된 사본을 표시합니다. 복구 범위는 오류가 난 설치 기록 하나입니다.
- 모드 제거가 중단되어 설치 때 추가한 파일이 사라졌다면 게임 상세의 **모드 파일 복원** 또는 `mods recovery <게임> --restore`에서 원래 위치로 되돌릴 수 있습니다. 활성·비활성 위치의 충돌과 모든 사본의 Defender 검사 결과를 확인합니다. 복원이 중단되면 완료된 파일은 다시 쓰지 않습니다. 사본은 별도로 정리를 승인할 때까지 남겨 둡니다.
- 중단된 모드 제거 작업에서 모드가 그대로이거나 제거가 끝났다면 게임 상세의 **사본과 진행 기록 정리** 또는 `mods recovery <게임> --cleanup`으로 해당 작업의 사본만 정리할 수 있습니다. 정리 도중 다시 종료되면 남은 수량을 확인하고 새로 승인할 수 있습니다. 모드, 설치 기록과 원본 백업은 유지합니다.
- 모드 설치 때 원본을 교체한 경우에도 **복구 미리보기**에서 변경할 위치를 확인하고 복원할 수 있습니다. 설치 전 백업과 제거 도중 되돌려 놓은 원본을 대조하고, 비활성 모드는 꺼 둔 위치로 먼저 복원합니다. 해당 작업이 만든 빈 하위 폴더만 정리합니다. 자동 실행에는 `--restore --yes --include-originals`가 필요합니다. 증거가 모자라거나 파일이 바뀌면 복원과 사본 정리를 보류합니다.

### 동시 작업과 화면 안내

- 게임 파일을 변경하기 전에 같은 이유로 멈춘 작업은 상세 화면에 안내를 한 번 표시합니다. **다시 확인**, **설치 로그**, **닫기**를 함께 제공하고, 부분 복구가 필요한 경로는 따로 표시합니다. 모드 복구 사본 경로에 초점을 맞추고 Enter를 누르면 경로를 선택할 수 있습니다.
- 같은 게임에서 설정 저장·모드 전환·모드 제거가 겹치면 새 설정 저장과 모드 설치·켜기·끄기도 잠시 멈춥니다. 조회와 미리보기는 계속 사용할 수 있습니다. 작업이 여러 개 중단됐다면 프로필 전환, 모드 제거, 설정 저장 순으로 복구할 항목을 안내합니다.
- 확인창이 열려 있는 동안 다른 작업이 시작되면 적용 전에 다시 확인합니다. 모드 파일이나 작업 기록이 같은 내용의 다른 파일로 교체되면 복구 과정에서 해당 파일을 덮어쓰거나 삭제하지 않습니다.
- 설정 저장, 모드 전환 또는 모드 제거가 끝나지 않으면 같은 게임의 번역기·폰트 설치와 Unity 번역기 정리·재설치를 잠시 멈춥니다. 상세 화면에서 이유와 복구 방법을 확인한 뒤 **다시 확인**을 누를 수 있습니다.
- 진행 도중 다른 작업을 감지하면 XUnity 파일과 로더·번역기 설치 기록을 함께 되돌립니다. 다른 프로그램이 파일을 교체해 원상 복구가 어려우면 그 파일과 백업을 보존하고 부분 복구로 표시합니다.
- 메시지와 설치 로그의 닫기 버튼은 해당 창을 열 때만 키보드 포커스를 받습니다. 실행 중인 모드 제거 작업에서 만든 표식·사본과 같은 경로에 다른 파일이 들어오면 교체된 파일을 보존합니다.
- 라이브러리 필터를 연달아 바꾼 직후 화면을 새로 불러오면 마지막 변경이 사라질 수 있던 문제를 수정했습니다.

### 명령줄 옵션

- CLI 설정 저장에서 잘못된 미리보기 옵션과 같은 항목의 중복 지정을 거부합니다. 입력한 설정값은 오류 메시지에 표시하지 않습니다.
- CLI에서 `install --version`으로 번역기 버전을 지정할 수 있습니다. 잘못 쓰거나 중복된 설치 옵션은 실행 전에 거부합니다. `plan`은 설치가 보류된 동안에도 조회할 수 있습니다.


## [0.1.33] - 2026-12-20

- Unity 번역기 관리에서 IndieDeck 설치본과 직접 추가한 XUnity 복사본을 함께 확인하고 정리할 수 있어요. 수동 설치본만 제거하는 기능도 유지합니다. 여러 로더가 있으면 재설치 대상과 보존할 항목을 먼저 보여 줍니다.
- IPA 번역기가 `Plugins/Plugins`에 설치되던 문제를 수정했습니다. 이전 중첩 설치와 이미 사라진 번역기·로더의 설치 기록도 검토 후 백업하고 정리할 수 있어요. 설정, 번역문, 폰트, 다른 모드와 실제 로더 파일은 유지합니다.
- 정리 중 파일이나 설치 기록이 달라지면 작업을 중단합니다. 잠긴 파일, 접근 권한, 남은 로더 파일, 설치 대상이 모호한 경우에 맞춰 다음 단계를 안내합니다.

## [0.1.32] - 2026-12-20

- Unity 게임에 추천 TMP 폰트가 남아 있어도 XUnity.AutoTranslator를 다시 설치할 수 있어요. 기존 폰트와 설정 파일을 유지하고, 폰트가 없을 때만 함께 설치 옵션을 표시해요.
- 로더를 바꿔 기존 폰트의 연결이 빠진 경우, 설치 기록과 파일이 일치하고 현재 설정이 비어 있으면 폰트 관리에서 연결을 미리 보고 저장할 수 있어요.

## [0.1.31] - 2026-12-20

- Windows에서 DeepL API 키를 암호화한 보관함에 등록하거나 선택한 게임에서 가져올 수 있습니다. 적용할 게임과 주·보조 번역기를 확인한 후 저장합니다. 게임 INI와 백업에는 평문 키가 남을 수 있습니다.
- 번역기 옵션 비교에서 동일 버전과 반복 경고를 요약하고 같은 설정값을 접어 둡니다. 좁은 패널은 두 열로 바뀝니다. 보조 DLL 버전은 XUnity 버전 집계에서 제외하고 설정 변경과 실제 버전 불일치를 구분합니다.
- Windows에서 한국어와 영어로 보관함과 설정 화면을 검사합니다. 설치·실행·제거 검사를 통과한 파일의 해시를 다시 확인한 뒤 자동으로 정식 배포합니다.

## [0.1.30] - 2026-12-19

- Windows 설치 마법사에 IndieDeck의 밤하늘 그림과 준비·파일 설치·완료 표시를 더했습니다. 현재 작업과 설치 폴더, 파일 처리 내역을 한 화면에서 볼 수 있습니다.
- 번역기와 폰트를 설치할 때 현재 단계, 대상 파일, 전송량과 로그를 카드에서 확인할 수 있습니다. 파일 크기를 아는 다운로드에만 진행률을 표시합니다.
- 게임 상세의 폰트 관리에서 Unity의 추천 번들, TMP 폴백 설정, 최근 XUnity 로그를 따로 확인합니다. RPG Maker MV·MZ, Ren’Py, Godot, Unreal은 외부 파일과 설정을 읽기 전용으로 점검합니다.
- Unity 6 IL2CPP에서 한국어 폴백을 불러오지 못하면 조건에 따라 XUnity 5.6.4 교체를 검토할 수 있습니다. 기본 버전은 5.6.1이며 맑은 고딕 사용은 별도로 저장합니다.
- 목록의 행과 섬네일을 재사용합니다. 스캔 도중에도 확인된 게임을 열 수 있고, 스캔 완료나 게임 종료 후에는 선택한 게임의 상세 정보를 다시 읽습니다.
- 하단 알림에서 최근 결과를 최대 20건까지 확인하고 경고와 오류만 표시할 수 있습니다. 경고와 오류는 진행 안내로 덮지 않습니다.
- `registry check --online`이 GitHub 안정판의 버전 번호 전체를 비교합니다. 조회 실패는 `unknown`, 버전을 고정하지 않은 항목은 `dynamic`으로 표시합니다. 두 경우 JSON의 `stale`은 `null`입니다.
- Windows에서 다른 드라이브에 둔 프로젝트도 독립 보안 검사를 실행할 수 있습니다. 모의 게임은 C 드라이브에 만들고 로그와 화면은 프로젝트의 `out`에 저장합니다.
- `npm run typecheck`가 모든 TypeScript 프로젝트를 다시 빌드해 형식 오류를 검사합니다.
- 의존성에 포함된 `semver`를 각 버전 계열의 패치 릴리스로 업데이트했습니다.

## [0.1.29] - 2026-12-05

- Unity 게임 상세의 **번역 파일**에서 XUnity가 현재 사용하는 번역 폴더를 열거나, 자동 생성 파일을 탐색기에서 바로 선택할 수 있습니다. 대상 언어를 바꾼 게임은 기존 언어 폴더도 찾아갈 수 있습니다.
- 게임 실행 중에 새 번역 파일이 생기면 **위치 다시 확인**으로 찾을 수 있습니다. 아직 파일이 없을 때는 현재 열 수 있는 상위 폴더를 안내합니다.

## [0.1.28] - 2026-12-05

- Unity 번역기 새 설치와 충돌 파일 강제 설치 확인창에 호환되는 추천 TMP 폰트를 함께 설치하는 선택지를 추가했습니다. 충돌 검토로 넘어가도 선택이 유지됩니다.
- 공식 XUnity 배포본의 공용 DLL 버전이나 다른 로더의 남은 설정을 중복 번역기로 오인해 폰트 설치를 막던 문제를 수정했습니다. 이전 버전에서 번역기를 설치한 게임도 상세 화면에서 폰트만 추가할 수 있습니다.
- 폰트 단계가 실패하면 완료된 번역기 설치와 백업을 유지하고, 폰트만 다시 시도할 수 있습니다.

## [0.1.27] - 2026-12-05

- Unity 새 번역기 설치가 수동 설치 파일과 충돌하면 결과에서 충돌 파일 목록을 검토하고 강제 설치를 선택할 수 있습니다. 승인한 원본을 자동 백업한 뒤 교체하고, 완료 화면에서 백업 위치를 확인할 수 있습니다.
- 검토 후 파일이 바뀌면 설치를 중단합니다. 다른 구성 요소가 관리하는 파일과 기존 번역 설정은 보호합니다. 설치 제거 시 교체한 파일을 백업에서 복원하며, 설치 뒤 사용자가 수정한 파일은 보존합니다.

## [0.1.26] - 2026-12-05

- 강제 정리를 마친 Unity 게임 상세에 **새 번역기 설치…**를 추가했습니다. v0.1.25로 정리한 게임도 백업 기록이 남아 있으면 런처를 다시 열어 설치할 수 있습니다.
- 새 설치는 호환되는 XUnity 버전과 로더를 먼저 보여줍니다. 기존 번역 설정과 번역문을 보존하고, 같은 내용의 공용 파일을 재사용합니다. 호환 BepInEx가 필요한 게임은 로더를 함께 설치할 수 있습니다.
- 공식 구버전의 공용 파일이 남은 경우, 파일 경로와 해시가 일치하는 항목을 확인 화면에 표시합니다. 승인하면 원본을 백업하고 교체하며, 새 설치를 제거하면 백업을 복원합니다. 출처를 확인할 수 없는 충돌은 경로를 표시하고 설치를 중단합니다.

## [0.1.25] - 2026-12-05

- Unity 게임 상세에서 **수동 설치 XUnity 강제 정리…**를 선택하면 여러 로더에 흩어진 XUnity.AutoTranslator 파일을 찾아 목록으로 보여줍니다. 확인한 파일을 원래 폴더 구조로 백업한 뒤 정리합니다.
- 수동 설치분과 런처 설치분이 섞여 있어도 관리 기록이 있는 파일, 다른 모드, 번역 설정과 번역문을 보존합니다. ReiPatcher 흔적이 있으면 남겨 둔 항목과 복구 방법을 안내합니다.

## [0.1.24] - 2026-12-05

- 게임 탐색 한도를 드라이브와 네트워크 공유마다 20,000개로 나눴습니다. 같은 드라이브의 여러 등록 폴더는 한도를 공유합니다.
- 기존 게임, 런처에 설치 기록이 있는 후보, 등록 폴더 바로 아래를 먼저 확인합니다. 빠른 결과를 라이브러리에 반영한 뒤 나머지 폴더를 검사합니다.
- 한도에 도달하면 확인한 게임을 보존합니다. 같은 런처 세션에서 **이어서 찾기**로 남은 폴더를 검사할 수 있습니다. 폴더 접근 실패와 엔진 판정 한도는 탐색 상세에 표시합니다.

## [0.1.23] - 2026-12-04

- Read the game's own title from Unity and RPG Maker metadata and keep the folder name searchable.
- Preview and repair invalid supported XUnity settings with a backup, including on the current translator version.
- Read live installation logs from the library or settings. Transfer progress preserves the current view and its controls.
- Show installation details in Windows Setup and reduce repeated work during game detection.
- Choose and remember the browser companion panel's corner. Collapse, reopen, and navigate the panel on smaller screens.

## [0.1.22] - 2026-11-20

### Library and settings navigation

- Keep keyboard and gamepad focus on the same game or its controls after a list refresh or a favorite change.
- Reach any of the nine settings sections from the settings header and return to the library from the bottom of the page.
- Keep unsaved translation defaults and scan depth when navigating within an open settings view.
- Preserve the expanded or collapsed browser installation guide when settings refresh during the session.

## [0.1.21] - 2026-11-18

### Library and settings

- Keep a known game in the library when its drive is offline during an individual refresh.
- Save launcher configuration atomically, retain the previous valid file, and offer recovery with the original damaged bytes preserved.
- Prefer game executables over installation tools. The game details let you select an executable inside the game folder or restore automatic detection.
- Keep unsaved translation edits when a filter hides the game and ask before discarding them on a game switch. Identify configured font bundles missing from the game folder.
- Collapse extra display controls, show active library filters and clear them together. Excluding a selected game also clears its details.
- Start the library while the optional MTool status check runs. Limit repeated ZIP progress updates and keep the reviewed product unchanged when a new archive selection is cancelled.
- Preserve existing game associations when reviewing an imported store link and accept Korean BOOTH product pages in the launcher and Browser Companion 0.2.1.

### Build dependencies

- Replace the affected transitive glob dependency in the pinned node-gyp build tool with a local matcher limited to its two build-directory lookups.

## [0.1.20] - 2026-11-12

### Changed

- Set the Windows Setup wizard to Malgun Gothic 10pt and declare system DPI
  awareness so Windows can render the installer text without DPI virtualization.
- Export Browser Companion to a stable `browser-companion/current` path and
  refresh verified launcher-owned files on startup. Extension version 0.2.0 is
  independent of the launcher; its popup offers an explicit reload action.
- Expand the companion popup to 600px and add a larger optional product-page
  panel with persistent collapse/hide controls and site/global disable actions.

### Security and validation

- Auto panels are off by default, request only the selected supported origin,
  validate public product routes before reading page metadata and stop exports
  after same-document navigation. Image capture and file export remain explicit.
- Stage and journal extension updates, recover interrupted moves and preserve
  modified, extra or linked files instead of overwriting uncertain ownership.
- Add hosted-only installer font/DPI inspection and isolated real Chromium
  panel tests alongside existing packaged startup and security checks.

## [0.1.19] - 2026-11-10

### Added

- Read-only image previews with an explicit toggle and selectable delayed hover
  or right-click activation for library/detail artwork and Steam/GOG candidates.
- Per-game list thumbnail hiding, explicit adult/general/unclassified labels,
  multiple purchase-site labels, list badges and combined persistent filters.
- Connected product sites appear separately from user-declared purchase sites.
  Neither purchase ownership nor age classification is inferred from links.

### Security

- Search previews accept only the current game's issued search result IDs, do
  not change cover selections and cap concurrent preview requests at two.
- Hidden list images create no image nodes or hover bindings. List artwork waits
  for preferences to load, and remains suppressed on preference read/write error.
- Legacy library preferences retain their values without an automatic rewrite;
  bounded, validated new metadata uses the existing link-safe atomic storage.

## [0.1.18] - 2026-11-10

### Added

- Optional browser companion artwork capture from the selected official product
  page's Open Graph/Twitter image metadata. Capture is explicit and bounded to
  the active main frame; product-only exports retain the legacy format.
- Imported artwork preview and a separate apply action for a selected installed
  game. Validated image bytes persist as a launcher-owned cover copy and update
  the library immediately. Product connection saving remains independent.
- Match the product title and pasted connection fields to the dark theme so
  edited text remains readable during artwork review.

### Security

- Independently validate public provider CDN URLs before preview requests; reject
  arbitrary hosts, signed query parameters, redirects, active image formats and
  oversized responses. No cookies, referrers or account headers are transferred.
- Applying uses the same short-lived preview bytes without a second download,
  requires main-issued candidate/preview IDs and an existing installed game.
- The extension adds `scripting` alongside `activeTab` for one-shot metadata
  capture. It does not request host/background privileges or download images.

## [0.1.17] - 2026-11-10

### Added

- Fullscreen library mode with keyboard and standard gamepad navigation,
  repeat-safe activation, modal boundaries and visible focus states.
- Xbox/Steam registration details, user-selected Windows shortcut export and
  strict `--fullscreen` / opaque `--launch-game` entry options for both startup
  and an already running launcher. Official Windows gaming settings actions.
- Owned game session tracking, duplicate-launch prevention, configurable
  minimize-on-launch and optional restore, with quiet background image/controller
  work and a deferred startup update check.

### Security

- Launch directory/executable and identity checks remain required when the
  optional launch antivirus scan is off. Revalidate after scanning before spawn.
- Reject game-file maintenance/config/mod writes for tracked games and version
  activation while owned games are active. No game priority, affinity, power-plan
  or unrelated-process changes are introduced.

### Fixed

- Apply fullscreen startup intent when creating the native window and verify
  packaged startup before publishing. The unpublished v0.1.16 validation tag
  failed its packaged fullscreen startup gate and is superseded.
- Refresh existing MTool action buttons when delayed security status changes
  arrive after a handoff, preserving focused forms and unsaved options.

## [0.1.15] - 2026-11-10

### Added

- Manual cover images through a file picker, a picker starting in the game
  folder, and native file drag and drop. Validated copies are stored in launcher
  data, appear immediately in the library and persist across restarts.
- Manual cover removal restores the previous store selection or automatic image.
- Browser companion connection-data copy, pasted product URL/JSON preview,
  connection-file drop, editable display names and explicit links to ordinary
  installed games. Game detail offers a shortcut with its game preselected.

### Fixed

- Network errors containing signed CDN URLs no longer appear as signature
  failures solely because a URL contains a signature query parameter. This
  changes error presentation; it does not resolve a GitHub service outage.
- Failed Windows CI packaging remains nonzero through builder shutdown handlers.

## [0.1.14] - 2026-11-08

### Added

- Library sorting, favorites, and non-destructive same-name candidate views.
- A global opt-out for game launch scans (enabled by default); installation and
  MTool security checks continue to apply.
- Browser companion installation guidance, GOG cover search and bounded launch
  diagnostics for processes started by the launcher.
- The unpublished v0.1.13 validation tag is superseded after an upstream
  artifact download failed during release packaging.

## [0.1.12] - 2026-11-08

### Security

- Override vulnerable build-time minimatch versions with 11.0.5 while leaving
  unaffected older dependency branches unchanged. CI and release checks now
  reject moderate-or-higher dependency advisories.
- The override crosses upstream major-version ranges. Windows distribution and
  file-filter behavior are checked; macOS universal packaging is not verified.

## [0.1.11] - 2026-11-04

### Added

- A separate Microsoft Defender provider for Windows desktop security checks,
  with engine/signature status, scoped no-detection/attention/not-checked results,
  explicit intelligence updates, cancellation and renderer-reload recovery.
- Required checks for desktop translator/font archives before use, the game ZIP
  source and unpublished extraction stage before publication, each launched game
  executable, managed version directories before activation, and MTool/selected-
  game executables before handoff. Manual full game-folder checks are available
  from game details.
- Security settings and official Windows Security/Malware Zero help actions.
  Malware Zero remains a separate manual tool; its package and database are not
  embedded or reused.

### Hardened

- Canonical matching of the same local application document accepts Chromium's
  literal tilde and Node's `%7E` file-URL spelling for Windows short paths while
  retaining the exact window/frame, path, query and fragment restrictions.
  The failed v0.1.10 validation tag was not published as a release.
- Registered asset downloads require approved HTTPS sources and redirects,
  scoped GitHub authorization, transfer/time bounds and ordinary cache files.
- Main validates the exact application WebContents/frame/document for IPC,
  denies browser permissions and renderer remote requests, and restricts generic
  external links to canonical declared URLs.
- Game and external-tool process environments omit named credential families
  and Node/Electron injection controls while preserving normal OS/game values.
- ZIP preflight rejects Windows path aliases, selected external-decoder entries
  use protected arguments, and copied mod/font inputs are bound to inspected
  content before receipt-backed writes.
- Electron is updated to 43.8.7. Its official release note describes a Wayland
  hidden-parent-window crash fix; this update is not presented as a CVE fix.

### Scope notes

- The first scanner supports standard Windows layouts and defaults to 20,000
  files, 20 GiB and 15 minutes. Unavailable, stale or incomplete checks block the
  required desktop actions. Core/CLI scan callbacks are opt-in.
- The seven-day intelligence-age cutoff is an IndieDeck freshness policy, not
  a Microsoft definition-expiry date.
- Existing Defender cloud/real-time policies still apply. No silent elevation,
  protection disable, exclusion change, automatic cleanup or new game firewall
  is introduced. This is not an execution sandbox or a detection guarantee.
- The existing launcher-updater GitHub/SHA-512 path has no new antivirus gate.
- A real local native probe checked one unchanged 77-byte synthetic C-drive text
  file. It did not update intelligence or inspect real games, D-drive contents,
  Malware Zero databases or malware samples.
- Post-fix Korean/English source flows and local packaged ASAR security/history
  checks passed on Electron 43.8.7. The package checker verified 64 required
  entries and 73 critical runtime hashes.
  Post-fix source verification reported 532 tests: 530 passed, none failed and
  two skipped, plus build and registry checks. Actual portable startup passed
  both normal and native 8.3 TEMP/TMP cases with exit zero and screenshots.
  Exact-commit CI and public release remain separate checkpoints recorded after
  completion in the security verification document.

## [0.1.9] - 2026-11-03

### Added

- A separate game-detail card for the latest saved pre-reinstall comparison,
  including a recorded timestamp, review after app restart and explicit deletion
  of that game's record. The card remains available without an active translator
  payload or maintenance preview.
- A bounded local store retaining the latest report for at most 20 games. Only
  schema-allowed values and relative configuration paths are persisted;
  credentials, arbitrary text, directories and unknown key names are omitted.
  The saved view identifies values deliberately hidden from the record.

### Scope notes

- A saved report describes the earlier reinstall review. It does not restore
  settings, rerun detection or simulate upstream configuration migration.
- Damaged, oversized or linked history is preserved and blocks history writes.
  A history-save failure does not change a committed reinstall into an operation
  failure; the report remains available for the current session with a warning.
  Drive disconnection and incomplete scans do not automatically prune records.
- The full source suite reported 435 tests: 433 passed, none failed and two were
  skipped. This change adds 11 history-store and two renderer-helper cases.
  Korean and English history flows passed through four separate Electron
  processes each, covering persisted review, deletion, a later empty startup and
  damaged-file preservation with unchanged game bytes. Full desktop-flow,
  packaging and public-release results are separate checks.

## [0.1.8] - 2026-11-03

### Added

- Current-option and registered-schema reference comparison in Unity translator
  maintenance and reinstall confirmation. The report distinguishes missing file
  keys, declared version additions, mapping/file-location moves and unconfirmed
  evidence while keeping the existing configuration unchanged.
- Primary and fallback provider version requirements and configured-field status
  in the comparison, with credential, URL and identifier values omitted. Safe
  boolean and numeric provider options can show their current values.
- A way to reopen the pre-reinstall comparison from the completed operation and
  maintenance cards. Main retains the latest redacted report per game for at
  most 20 games through renderer reloads; quitting the application clears it.

### Fixed

- Saved non-secret provider fields and boolean options now reflect their actual
  values; primary and fallback settings appear as separate labelled groups.
- Translation settings appear earlier in game details, technical mapping
  information is collapsed, and save/backup feedback remains visible after the
  form refresh. Saving refreshes related game details without changing global
  defaults for new installations.

### Scope notes

- Registered schema defaults are partial reference data, not versioned upstream
  defaults or a plugin migration simulation. Reinstall does not reset or move the
  user's settings. Config-tag hints and conflicting versions, including a
  receipt/DLL disagreement, cannot establish a confirmed option-introduction
  claim.
- Tests use synthetic game/config fixtures and offline Electron flows. Live
  translation/API success and durable comparison history remain unverified or
  unimplemented respectively.
- The full source suite reported 422 tests: 420 passed, none failed and two were
  skipped, including 26 new core/comparison/renderer cases. Desktop flows and
  packaging/release checks are recorded separately.

## [0.1.7] - 2026-11-02

### Added

- Store/browser connection settings with fixed official site, login, library
  and client-download entry points, plus selected official-client protocol
  handoffs. Browser or launcher dispatch remains distinct from verified account
  access, ownership and completed installation.
- Optional explicit-click browser companion product-link export. Review a
  system-picked metadata file and optionally associate its product with a
  managed game without changing installation ownership or game files. Open the
  connected product pages from that game's detail view.
- Versioned connection persistence and renderer ordering guards; damaged
  connection data is preserved and blocks saved-state changes until recovered.

### Scope notes

- Personal browser profiles, passwords, cookies and history are not imported.
  Manual browser-extension loading remains separate from the launcher package.
  Direct OAuth/butlerd login, store downloads and Native Messaging remain planned.

## [0.1.6] - 2026-11-02

### Added

- Managed product, release and installation records around downloaded Classic
  ZIP games. A full package can be installed as a new game or explicitly linked
  as another version of an existing managed game. The first copy becomes active;
  later copies stay inactive until selected. Older copies remain in the library.
- Version selection in archive settings and managed game details, with a
  confirmation before joining a package to an existing game/edition. Labels and
  filename version hints are not treated as verified publisher versions.
- A durable managed-ZIP installation journal and recovery of published copies
  whose library registration was interrupted. Recovery retains previous active
  copies and only cleans staging directories whose identity and ownership match.

### Scope notes

- No save, configuration, mod or translator-receipt migration is performed.
  Shared save paths outside game folders may still be used by individual games.
  This journal does not change the process-local translator transaction scope.
- Store login/download clients, official-client handoffs, patches and additional
  archive formats remain planned.

### Verification notes

- Disposable ZIP/catalog fixtures exercise explicit grouping, old-version
  preservation, publish/register recovery without the source archive, repeated
  recovery, atomic activation-save failure, storage-identity mismatch, low disk
  space and ownership/link checks during stage cleanup. Real power loss and
  removable-drive disconnects are not simulated by these fixtures.
- Korean and English desktop flows drive product confirmation and explicit
  version activation/reload/revert through the real main/preload/renderer path;
  no purchased game, store account or game process is used.

## [0.1.5] - 2026-11-02

### Added

- Game artwork in the library and detail views. Local covers are used before
  automatic Steam artwork, while a user-selected Steam image takes precedence.
  Steam artwork can be found using a matching installed manifest or
  `steam_appid.txt`, or selected from an explicit title search. The latter sends
  the title to Steam and stores the selected app ID in launcher data.
- Bounded image decoding and download sizes, lazy loading, concurrency limits,
  main-owned game identity and Steam search-result validation. An app ID may be
  a development hint rather than proof of a correct match; users can select a
  different result. Cached image bytes are kept only in memory for the session.
- Local MTool handoff for Wolf RPG, Ren'Py and KiriKiri alongside RPG Maker.
  The user still controls translation inside MTool; success is not inferred.

### Security

- Updated Electron to 43.8.6 and patched affected build dependencies. The npm
  high-severity audit passes; 15 moderate advisory findings remain in the
  build-tool minimatch dependency tree.

### Verification notes

- Offline tests exercise the game artwork search/selection and saved mapping,
  including a renderer reload, with mocked Steam responses. Actual MTool/game
  execution and a public-feed upgrade from a previous version are not implied.

## [0.1.4] - 2026-10-05

### Fixed

- Drive-root and UNC library containment no longer append a duplicate separator,
  so a registered `D:\\` can display and address its discovered child games.
- Engine-marker-only parent directories no longer hide playable builds below
  them. Bulk discovery first requires a regular, non-helper executable before
  performing engine classification; direct `detectGame` diagnostics are intact.
- `Windows`, `Temp`, `Program Files` and `Users` are no longer globally forbidden
  game-folder names. Actual OS locations, metadata, dependencies and links remain
  excluded, and overlapping registered roots are deduplicated.

### Added

- Settings for a bounded 0–12-level scan depth, with 6 recommended for broad
  libraries. New configurations default to 6; existing saved choices, including
  2, are preserved. Save the depth and request a full rescan to apply it.
- Main-owned, reload-recoverable scan progress with visited/candidate/game counts,
  current directory, depth-limit and unreadable-directory notices, and explicit
  cancellation. Directory counts are not presented as a fabricated percentage.
- Cooperative asynchronous traversal with a 20,000-directory budget. Cancelled
  or over-budget scans retain the previous saved index. Access-error branches
  retain their previous rows rather than being interpreted as game deletions.
- Bulk engine scoring separately caps each engine's directory-listing probes at
  128. Inconclusive engines cannot swallow deeper games; unaffected engine
  signatures remain usable, and affected previous rows are retained with a notice.
- A source-linked discovery guide comparing Playnite candidate scanning with
  Lutris/Steam and Heroic/Legendary installation-manifest discovery. Store imports,
  unknown-engine registration and shortcut/batch execution are not implemented.

### Distribution notes

- The stable installer/update artifacts include this scanner and UI. Installed
  0.1.3 users can request the new release through Settings → Launcher updates;
  Portable users replace the executable manually. Native public-feed
  `0.1.3 → 0.1.4` installation is not claimed by offline updater tests.

## [0.1.3] - 2026-10-05

### Added

- Per-operation installation/removal progress with real loading bars, explicit
  stages, current-asset byte counts, collapsible logs and persistent result cards.
- Renderer reload recovery through main-owned operation snapshots and outcomes.
- Targeted game refresh after success or failure, atomically saved library
  revisions and one post-state for badges, audit, statistics, detail and config.
- Offline Korean/English Electron flows for install/removal and a mocked
  installed-layout launcher update, including progress, renderer reload, busy
  restart refusal, asynchronous native failure, retry and the restart mutation
  gate.
- Optional Unity TextMeshPro font recommendations by detected Unity line and
  target language, including opt-in translator-plan fonts and a bounded
  standalone fallback-font action for an existing compatible XUnity install.
- A local MTool handoff for RPG Maker MV/MZ and RGSS games, with an explicit
  bundle connection, single game-executable argument, open-only/manual fallback
  and targeted refresh. IndieDeck does not install, update or own MTool changes.
- Previewed cleanup and compatible reinstall for recognised Unity XUnity
  translator payloads, with retained backups, original-baseline receipt
  inheritance and process-local rollback. Unknown files, unsafe ownership and
  ReiPatcher installations remain blocked.
- Side-by-side classic ZIP game import with source hashes, optional labels and
  library registration. 7z and RAR are recognised but still require manual
  extraction.
- A Settings launcher-update card for installed builds. Startup performs a
  check-only request after eight seconds only while update state remains idle;
  checking again, downloading and confirming restart are separate user actions.
  Progress and downloaded state survive a renderer reload through a main-owned
  monotonic snapshot.

### Changed

- Launcher downloads and installs are no longer automatic. Native
  `autoDownload` and `autoInstallOnAppQuit` are disabled. After confirmation,
  IndieDeck closes and opens the assisted NSIS updater; the wizard is visible
  and the app is configured to relaunch after it finishes.
- Portable, source-development and updater-disabled preview modes expose a fixed
  official latest-release fallback instead of invoking the native updater.

### Security

- Updated Electron to 43.7.7 and `js-yaml` to 4.3.2 to incorporate their
  upstream security fixes.

### Fixed

- Late game/config responses can no longer replace a newer selection or mutation.
- User changes to modified files and unverified snapshots survive removal;
  unresolved entries retain their receipt for a later recovery attempt.
- Rollback gaps and receipt-write failures retain their actual file outcomes.
- Reusing an already installed loader no longer requests unnecessary user work.
- Concurrent file changes and game launches are rejected during maintenance;
  one launcher instance owns the mutation queue.
- The ordinary Desktop Install action continues to block reinstalls that would
  overwrite an original management baseline. Recognised XUnity payloads use the
  separate scoped cleanup/reinstall preview; other update/repair paths remain
  blocked rather than being treated as an ordinary install.
- Desktop removal validates the exact receipt object it will apply, rejects
  legacy/hashless/escaping or linked records and protects the detected executable.
- Copied font/mod files now retain post-install hashes; canonical receipt IDs
  accept safe Korean names and internal spaces. Copy/hash failures roll back
  instead of leaving an apparently successful, unremovable install.
- Update installation is refused while game-file mutations are pending or
  Windows is ending the session. The restart reservation is acquired before
  native quit, blocks new mutations, and is released after synchronous or
  asynchronous installer-launch failure so the verified download can be retried.

### Distribution notes

- Offline updater tests cover the controller and renderer state model with a
  mocked native updater. The Korean/English desktop flows use an installed-layout
  harness but do not launch native NSIS. Distribution checks cover the real NSIS
  artifacts, blockmap, `latest.yml` and packaged update configuration. None of
  those lanes proves a live public-feed installation.
- A public `0.1.2 → 0.1.3` update exercises the older 0.1.2 client. The new
  0.1.3 settings/download/restart flow remains unverified against a real public
  `0.1.3 → N+1` pair until that later stable release exists and is recorded.

## [0.1.2] - 2026-08-23

### Added

- The launcher now shows its own version: a chip beside the brand and a fuller
  about line (installed vs portable, update mode) in the new settings view.
- Assisted Windows installer. The setup wizard shows the product name and
  version and lets the user pick the installation directory.
- In-place upgrade across directories: the installer reads the previous
  installation location from the registry and targets that folder even when it
  is not the default, so an old copy elsewhere is detected, uninstalled and
  replaced where it stands.

### Changed

- Simplified top bar: brand with version, search, refresh and settings. Global
  options moved into an in-app settings page (general, translation defaults,
  library roots) - no navigation, so the CSP/IPC boundary of the single window
  is untouched. Plan resolution now reads saved defaults instead of DOM state.
- Game detail pins Play / Open folder in a sticky header visible at any scroll
  depth; launching is disabled with an explanation while a task runs, and the
  uninstall action moved out of the fixed bar to the translator plans it
  undoes.
- Empty library offers an add-folder call to action.

## [0.1.1] - 2026-08-23

### Added

- Disk-evidenced translator install health. Per game, the launcher now
  classifies installs as healthy, update-available, version-conflict,
  duplicate-variants, multiple-versions, orphaned, unmanaged, managed-drift,
  corrupt-receipt, newer-than-registry or version-unknown, keeping every issue
  instead of one verdict.
- A strict receipt reader that preserves damaged receipts as evidence rather
  than silently dropping them, distinguishing parse, schema and unsafe-entry
  failures.
- Ownership hashes: files recorded by a receipt are compared against what is on
  disk, so hand edits surface as drift instead of being overwritten later.
- Shared core test fixture module (fake game folders, PE version resources,
  receipt samples) used by the new installation-health tests.

### Changed

- Translator update findings compare against the best release compatible with
  the specific game - engine, backend, architecture and endpoint - instead of
  the newest registry-wide release.
- Logical loader variants that share marker paths are disambiguated by the
  game's scripting backend before any duplicate or orphaned finding fires.

### Documentation

- Added `docs/launcher-ux-guide.md`, the install/recovery UX implementation
  contract, including per-step definitions of done for the remaining rollout.

## [0.1.0] - 2026-08-21

### Added

- Windows x64 per-user installer and single-file portable executable.
- Tag-driven GitHub Release workflow with version consistency checks, tests,
  dependency audit, packaged-app smoke test and SHA-256 checksums.
- Installed-build update checks backed by GitHub Releases. Updates install only
  after the launcher closes normally; portable builds update manually.
- Korean and English catalogues across the desktop, CLI and compatibility
  findings.
- Declarative detection for 17 game engines, version-aware translator planning,
  transactional translator/mod management, configuration editing and health
  checks.

### Fixed

- Case-insensitive probe cache lookups now resolve the real directory spelling,
  so Linux CI and case-sensitive filesystems classify RPG Maker projects
  consistently.
- Renderer configuration reads can no longer request unredacted credentials.
- Configuration previews, CLI JSON and write results cannot return executable
  patches or plaintext credentials to unprivileged output, including
  invalid-plan responses.
- The desktop preload bridge is sandboxed, post-load navigation is denied, and
  only HTTPS links may be opened externally.
- Filesystem mutations are serialised in the main process, and a normal window
  close is blocked until queued writes finish so an update cannot interrupt a
  transaction.

### Distribution notes

- This release is unsigned. Windows SmartScreen can therefore show an unknown
  publisher warning; compare downloads with the attached `SHA256SUMS.txt`.
- The updater artifacts and packaged update configuration are verified. A real
  0.1.0-to-0.1.1 update can only be tested after the next version is published.

[0.1.0]: https://github.com/tjwlstj/indie-deck/releases/tag/v0.1.0
[0.1.1]: https://github.com/tjwlstj/indie-deck/releases/tag/v0.1.1
[0.1.2]: https://github.com/tjwlstj/indie-deck/releases/tag/v0.1.2
[0.1.3]: https://github.com/tjwlstj/indie-deck/releases/tag/v0.1.3
