# DeepL API 키 보관함과 후속 개발 계획

## 현재 사용할 수 있는 기능

1. **설정 → DeepL API 키 보관함 → 새 키 등록**에서 별명과 본인 키를 입력한다. 자동 선택은 `:fx` 접미사가 있으면 무료 API를 사용한다. 직접 서버를 지정할 수도 있다. [DeepL 인증 문서](https://developers.deepl.com/docs/getting-started/auth)
2. 이미 게임에 저장해 둔 키는 **해당 게임 → 번역 설정 → DeepL API 키 보관함 → 이 게임의 키 가져오기**에서 별명을 붙이고 파일 경로를 확인한다. 선택한 게임의 XUnity 공식 DeepL 설정만 읽으며 원본은 유지한다. 같은 키가 있으면 기존 별명과 서버를 유지한다.
3. **대상 게임 → 번역 설정 → DeepL API 키 보관함**에서 키와 주 번역기 또는 보조 번역기를 선택한다. 기존 편집 내용이 있다면 먼저 저장하거나 취소한다. 기본 키 지정은 목록의 첫 선택에만 영향을 준다.
4. **이 게임에 적용**을 누르고 경로와 교체 여부를 확인한다. 취소가 기본 동작이다. 확인하는 동안 INI가 바뀌면 중단한다. 적용 후 게임을 다시 시작한다.

기존 INI와 일치하는 XUnity 설치 한 개를 확인할 수 있어야 한다. 아직 INI가 없으면 플러그인이 처음 설정을 생성한 뒤 사용한다. 적용은 [인증 방식을 수정한 5.5.2](https://github.com/bbepis/XUnity.AutoTranslator/releases/tag/v5.5.2) 이상을 대상으로 한다. 같은 게임의 두 슬롯은 하나의 DeepL 인증 항목을 공유하므로 반대쪽에 이미 DeepL API가 있으면 적용을 중단한다. 비공식 웹 번역과 공식 API는 서로 다른 선택지다.

## 보호 범위

- 런처 데이터 폴더의 `deepl-vault.bin`은 Windows에서 Electron [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)로 전체를 암호화한다. 암호화 불가, 파일 손상 또는 경로 연결이 감지되면 평문 저장이나 자동 초기화를 하지 않는다.
- 보관함 목록에는 식별자, 별명, 서버, 기본 여부만 반환한다. 게임 가져오기와 적용 시 메인 프로세스에서만 키를 다룬다. 등록 화면에 직접 입력한 값은 등록 요청 후 지운다. 일반 설정 파일과 비교 기록에는 보관함 키를 넣지 않는다.
- DPAPI의 보호 경계는 Windows 로그인 계정이다. 같은 사용자 권한으로 실행되는 프로그램에 대한 완전한 격리를 보장하지 않는다. 게임의 신뢰도와 모드 구성을 확인한 뒤 적용한다.
- **XUnity에 직접 적용하면 게임 설정의 `[DeepLLegitimate] ApiKey`가 평문으로 남는다.** 예전 키는 게임의 `.indiedeck/backups` 아래 원본 설정에도 남을 수 있다. 게임 폴더를 공유할 때 설정과 백업을 함께 점검한다. 보관함에서 지워도 이 사본은 남고 키도 계속 유효하다. 노출된 키는 [DeepL 계정에서 비활성화](https://support.deepl.com/hc/en-us/articles/360020695820-API-key-for-DeepL-API)한다.
- 현재 흐름은 로컬에서만 동작한다. 키가 등록됐다는 표시는 DeepL 서버의 인증 성공이나 잔여 한도, 실제 게임의 번역 성공을 뜻하지 않는다.

## 다음 단계로 기록한 기능

### Windows Hello 사용 확인

데스크톱 연동은 기술적으로 가능하다. 이번 구현에는 Hello 호출과 생체정보 처리가 없다.

1. [CheckAvailabilityAsync](https://learn.microsoft.com/en-us/uwp/api/windows.security.credentials.ui.userconsentverifier.checkavailabilityasync)로 준비 상태를 구분한다. 미설정, 정책 차단, 장치 없음과 사용 중 상태에는 별도 안내를 제공한다.
2. Electron 메인 프로세스가 [getNativeWindowHandle](https://www.electronjs.org/docs/latest/api/base-window#wingetnativewindowhandle)로 현재 창의 HWND를 얻고, Windows 네이티브 모듈에서 [RequestVerificationForWindowAsync](https://learn.microsoft.com/en-us/windows/win32/api/userconsentverifierinterop/nf-userconsentverifierinterop-iuserconsentverifierinterop-requestverificationforwindowasync)를 호출하는 방안을 검토한다. 이 데스크톱 API의 문서상 최소 빌드는 22000이다. Windows 10 지원과 별도 경로의 타당성은 따로 검증한다.
3. 가져오기, 게임 적용, 키 교체와 삭제를 보호 대상으로 검토한다. 키와 작업, 대상 게임에 한정한 일회성 승인만 허용한다. 취소, 확인 실패, 정책 변경, 잠금 또는 창 교체 시 작업을 중단한다. 사용자가 보호를 켠 뒤 Hello를 쓸 수 없게 되어도 조용히 우회하지 않는다.
4. Windows Hello는 PIN을 포함한 사용자 확인 수단이다. 확인창만 추가해도 기존 DPAPI 파일의 복호화 자체에 Hello가 강제되는 것은 아니다. 기기 귀속 키와 복구 정책은 별도 설계가 필요하다. 패키지 환경에서 지원 여부, 취소, 잠금, 재부팅과 보호 해제 복구를 검증한 뒤 제공한다.

### 키 관리 확장과 번역 중계

- 사용자가 요청한 경우에만 [DeepL 사용량 API](https://developers.deepl.com/api-reference/usage-and-quota/check-usage-and-limits)에 연결한다. 계정 합계와 개별 키 한도를 구분하고 요금제가 제공하지 않는 값을 추정하지 않는다.
- 게임 연결 기록, 기존 키 교체 미리보기, 신규 설치 시 선택 적용, 여러 게임의 키 교체와 실패 복구를 별도로 설계한다. 기존 게임 전체에서 키를 자동 수집하지 않는다.
- [XUnity CustomTranslate](https://github.com/bbepis/XUnity.AutoTranslator#readme)를 사용하는 로컬 번역 중계를 검토한다. 게임에 제공자 키를 기록하지 않는 것이 목표다. 로컬 클라이언트 확인과 요청 한도, 런처 종료 이후 서비스 수명, 원문이 포함된 URL의 로그 차단을 먼저 검증한다.
- 게임별 사용량과 예산, 언어·제공자·용어집별 캐시, 보조 번역기로의 전환과 로컬 모델 연동은 이후 단계다. 사용자의 동의 없이 다른 제공자에게 원문을 보내지 않는다.

## 개발 검증

`npm run build` 후 Windows에서 `node --experimental-strip-types scripts/check-desktop-keys.mjs`를 실행한다. 영어는 환경 변수 `INDIEDECK_KEY_TEST_LOCALE=en`으로 검사한다. 임시 게임 두 개와 별도 테스트 프로필에서 실제 Electron 암호화와 화면, 취소 및 저장 결과를 확인한다. 네이티브 대화상자의 응답은 이 테스트에서만 모의 처리한다. 서비스 연결이나 실제 사용자 게임은 필요하지 않다.
