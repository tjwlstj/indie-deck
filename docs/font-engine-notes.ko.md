# 게임별 폰트 진단을 읽는 법

게임 상세의 폰트 진단은 **파일 존재, 설정, 실행 로그를 따로** 확인한다. 폴백은 게임의 원래 글꼴로 그릴 수 없는 문자에 쓰는 보조 글꼴이다. 폴백을 불러왔다는 로그가 있어도 특정 화면의 한글이 제대로 보이는지는 게임에서 확인해야 한다.

## Unity와 XUnity.AutoTranslator

1. **파일** — Unity 버전과 번역 대상 언어에 맞는 추천 TMP 번들을 확인한다. 게임 루트에 같은 이름의 파일이 있으면 해당 번들의 단독 설치 기록과 XUnity 통합 설치 기록에서 SHA-256 값을 찾는다. 기록이 하나로 확정되고 파일 내용이 일치하면 설치 당시 상태와 같다고 표시한다. 이 비교로 배포자나 파일 출처를 인증할 수는 없다. 별도로 받은 파일이나 기존 파일의 연결만 기록한 경우에는 비교할 값이 없을 수 있다.
2. **설정** — 설치된 XUnity의 설정에서 TMP 폴백이 비어 있는지, 추천 번들을 지정했는지, 다른 값을 쓰는지 확인한다. 전체 TMP 글꼴을 바꾸는 옵션도 따로 확인한다. 사용자 지정 값은 시스템 글꼴 이름이나 게임 리소스일 수도 있다. 진단은 그 값을 경로로 열지 않는다. [XUnity의 폰트 설정 안내](https://github.com/bbepis/XUnity.AutoTranslator/blob/master/README.md#font-overriding)와 [폰트 로딩 코드](https://github.com/bbepis/XUnity.AutoTranslator/blob/master/src/XUnity.AutoTranslator.Plugin.Core/Fonts/FontHelper.cs)를 참고한다.
3. **실행 기록** — 설치된 XUnity가 BepInEx용 한 종류이며 해당 설정과 일치할 때 [BepInEx의 로그](https://docs.bepinex.dev/master/articles/dev_guide/plugin_tutorial/3_logging.html) 중 게임 폴더의 BepInEx/LogOutput.log만 확인한다. 가장 최근 실행 구간에서 현재 폴백 이름과 일치하는 XUnity 메시지를 찾는다. [폴백 추가 결과](https://github.com/bbepis/XUnity.AutoTranslator/blob/master/src/XUnity.AutoTranslator.Plugin.Core/AutoTranslationPlugin.cs)와 [실패 후 재시도](https://github.com/bbepis/XUnity.AutoTranslator/blob/master/src/XUnity.AutoTranslator.Plugin.Core/Fonts/FontCache.cs)를 구분한다. 중간 경고 후 최종 성공이 기록되면 성공으로 표시한다.

### 번역기만 제거한 뒤 다시 설치할 때

게임 폴더에 추천 번들과 같은 이름의 일반 파일이 남아 있으면 번역기 선택지에 **기존 TMP 폰트 유지**가 표시된다. 이때 폰트 다운로드와 복사를 건너뛰고, 기존 INI는 유지한다. 새 번역기의 설치 기록에 기존 폰트와 INI를 다시 등록하지 않는다. 파일 이름만으로 폴백을 연결하지 않는다.

BepInEx와 MelonLoader는 다른 INI를 사용할 수 있다. 새 로더의 설정이 비어 있다면 설치 후 **폰트 관리**에서 연결 상태를 확인한다. 다른 로더에서 설치한 폰트가 기존 기록과 일치하고 현재 설정을 안전하게 편집할 수 있으면 **기존 폰트 연결 검토**로 변경안을 열어 미리 본 후 저장한다. 직접 추가한 파일은 출처와 버전을 확인한 뒤 연결한다. 링크된 경로나 손상된 설치 기록은 계속 보호한다.

### 결과가 헷갈릴 때

| 관찰한 내용 | 해석 |
| --- | --- |
| 파일 일치와 폴백 연결을 모두 확인했지만 실행 기록이 없음 | 해당 글꼴의 실행 결과는 아직 모른다. 로그 기록이 꺼져 있거나 검사 범위를 넘은 경우도 있다. |
| 추천 번들이 없지만 사용자 지정 폴백 로드에 성공함 | 실행 결과는 사용자 지정 폴백에 해당한다. 추천 번들의 파일 상태와 별개다. |
| Unity 6 IL2CPP의 폴백 실패 직전에 AssetBundle ICall 또는 GetPinnableReference 예외가 있음 | 엔진과 플러그인의 연동 문제를 의심할 근거다. 파일을 다시 받는 것만으로 해결된다고 단정할 수 없다. [XUnity 이슈 856](https://github.com/bbepis/XUnity.AutoTranslator/issues/856)과 [BepInEx 이슈 1151](https://github.com/BepInEx/BepInEx/issues/1151)은 개별 사례다. |
| 로그가 오래됐거나 버전이 다름 | 현재 설치 상태를 판단할 근거로 쓰지 않는다. |

로그는 파일 수정 시각이 **7일 이내**이고 현재 INI, 감지된 XUnity 핵심 DLL, 해당 추천 번들보다 오래되지 않은 경우에 사용한다. 종료 직후 설정이 저장되는 경우를 고려해 2초 차이는 허용한다. 현재 시각보다 2초 넘게 미래이거나 로그에 적힌 Unity 또는 XUnity 버전이 감지된 버전과 다르면 과거 또는 불일치 기록으로 구분한다. 사용자 지정 폴백은 추천 번들의 시각을 비교에서 제외한다. 이는 IndieDeck의 보수적 판정 기준이다. 로그에 실행 경계나 버전이 남지 않은 경우 정확한 실행 시점이나 버전은 보증할 수 없다.

## 다른 엔진에서 확인하는 범위

아래 엔진은 일반 파일로 노출된 후보와 설정 단서만 확인한다. 파일 후보는 확장자가 일치하는 비어 있지 않은 일반 파일이다. 파일 내용의 유효성, 글자 수록 범위, 런타임 사용 여부는 판정하지 않는다. 후보가 보이지 않아도 게임에 글꼴이 없다는 뜻은 아니다.

| 엔진 | 확인하는 단서 | 확인하지 않는 범위 |
| --- | --- | --- |
| RPG Maker MV | 감지한 게임 루트 또는 www 아래 fonts 폴더와 [gamefont.css](https://rpgmakerofficial.com/product/MV_Help/page/01_01_01_08.html)의 글꼴 선언 | 플러그인의 실행 중 변경, 외부 URL |
| RPG Maker MZ | fonts 폴더와 [System.json의 advanced 항목](https://rpgmakerofficial.com/product/mz/plugin/javascript/script_reference/database.pdf#page=5)에 있는 [본문·숫자·대체 글꼴 설정](https://rpgmakerofficial.com/product/MZ_help-en/01_08_12_02.html) | 설정한 글꼴과 실제 표시된 문자의 대응 |
| Ren’Py | game과 game/fonts의 [폰트 후보](https://www.renpy.org/doc/html/text.html#fonts), game/gui.rpy에 직접 적힌 [GUI 폰트 선언](https://www.renpy.org/doc/html/gui.html) | 스크립트 실행, 컴파일된 코드, [RPA 내부](https://www.renpy.org/doc/html/file_python.html) |
| Godot | 루트, fonts, assets/fonts의 [폰트 후보](https://docs.godotengine.org/en/stable/tutorials/ui/gui_using_fonts.html)와 project.godot의 [GUI 기본 글꼴](https://docs.godotengine.org/en/stable/classes/class_projectsettings.html#class-projectsettings-property-gui-theme-custom-font) | 테마별 재정의, [PCK·ZIP 내부](https://docs.godotengine.org/en/stable/tutorials/export/exporting_projects.html) |
| Unreal Engine | Content/Fonts, 바로 아래 프로젝트의 Content/Fonts, Engine/Content/Slate/Fonts의 [TTF·OTF 후보](https://dev.epicgames.com/documentation/en-us/unreal-engine/importing-fonts-in-unreal-engine) | 실제 UI 연결, 변환된 에셋, [패키지 내부](https://dev.epicgames.com/documentation/en-us/unreal-engine/packaging-your-project) |

## 검사 한도와 개인정보

진단 한 번에 파일 최대 16개, 폴더별 항목 96개와 전체 항목 192개, Unreal 하위 프로젝트 폴더 8개까지 검사한다. 텍스트는 파일당 512 KiB, 추천 번들 해시 비교는 64 MiB까지 허용한다. 초과하면 해당 내용을 읽지 않고 제한이 있었다고 표시한다. 심볼릭 링크와 연결 폴더, 하드 링크된 파일은 건너뛴다.

진단 모듈은 게임을 실행하거나 설정을 쓰거나 네트워크에 연결하지 않는다. 화면에 보내는 진단 결과에는 엔진 분류, 상태 코드와 확인 여부만 담는다. 로그 원문, 설정 문자열, 파일 경로, 해시 값은 포함하지 않는다.
