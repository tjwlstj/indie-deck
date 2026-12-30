# 외부 화면 번역 도구 연결

2026-12-30 · IndieDeck 0.1.34 · Windows

게임을 선택하고 **화면 번역 도구 연결**을 펼친다. 설치해 둔 MORT 또는 LunaTranslator를 한 번 열거나 게임별로 실행 경로를 기억할 수 있다. 게임을 시작해도 OCR 도구가 자동 실행되지 않는다.

## 처음 연결하기

1. **도구**에서 MORT 또는 LunaTranslator를 고르고 **실행 파일 선택…**을 누른다. 게임 폴더 밖에 설치한 `MORT.exe` 또는 `LunaTranslator.exe`를 선택한다. 관리자용 파일이나 바로 가기는 지원하지 않는다.
2. 실행 파일과 작업 폴더를 확인한다. **취소**에 먼저 초점이 놓인다. 경로를 고른 것만으로는 외부 도구가 열리지 않는다.
3. **이 게임에 연결**은 선택한 도구, 실행 경로와 파일 확인 정보를 런처에 저장한다. 기존 연결이 있으면 교체한다. **한 번만 열기**는 저장한 연결을 바꾸지 않고 해당 프로그램 실행을 요청한다.
4. 연결해 둔 도구는 다음부터 **실행 전 검토 → 한 번만 열기**로 연다. 매번 실행 전 파일을 확인하고 보안 검사를 거친다. **실행 준비 취소**는 프로그램이 시작되기 전까지 사용할 수 있다.
5. 게임은 별도로 실행한다. **도구 실행 중**은 런처가 직접 연 프로세스를 확인했다는 뜻이다. 실제 인식 여부와 번역 결과는 외부 프로그램에서 확인한다.

**개인정보 확인** · IndieDeck의 OCR 연결은 화면 캡처, 클립보드 접근, 번역 요청을 하지 않는다. 실행 인수는 비어 있고 게임 경로와 문장, API 키도 전달하지 않는다. 외부 프로그램은 별도의 권한으로 동작한다. 저장된 설정에 따라 실행 직후 화면과 클립보드를 읽거나 내용을 온라인 서비스로 보낼 수 있다. 이 동작을 IndieDeck에서 차단하거나 감시하지 않는다. 신뢰하는 설치본을 사용하고 프로그램의 자동 인식과 온라인 번역 설정을 확인한다.

## 연결 없이 사용할 때

게임 세이브나 개인 정보가 보이지 않도록 게임 대사가 표시되는 부분만 인식 영역으로 선택한다. 번역을 마치면 외부 도구에서도 캡처를 중지한다.

- [MORT 기본 사용법](https://github.com/kmonkeyhead/MORT/blob/eba9837ea8cfe71b78abdd8bb0f7d6f75bdd8f00/README.md#how-to-use)에서 설명하는 순서는 인식 언어 설정, 리모컨의 영역 찾기, 적용, 번역 시작이다.
- [LunaTranslator 기본 사용법](https://docs.lunatranslator.org/en/basicuse.html)에서 OCR 모드를 고른 뒤 대사 영역을 지정한다. 게임 실행 파일을 끌어 놓으면 도구의 빠른 실행과 후킹이 시작될 수 있어 IndieDeck은 게임을 전달하지 않는다.

## 중지와 연결 해제

- 한 번에 OCR 프로세스 하나를 관리한다. 로컬 번역 서버와 OCR 도구는 독립적으로 관리된다. 다른 게임의 화면에서는 사용 중인 도구를 종료할 수 없다.
- **종료…**는 **이 런처가 시작한 자식 프로세스만 강제 종료**한다. 저장하지 않은 설정을 잃을 수 있으므로 가능하면 프로그램에서 먼저 종료한다. 기존 실행본, 하위 프로세스, 다시 시작한 런처가 발견한 프로세스에는 종료 요청을 보내지 않는다.
- 런처를 닫아도 도구가 남을 수 있다. 창 새로고침은 검토만 취소한다. 프로세스의 생성 시각이나 소유권 확인에 실패하면 외부 프로그램에서 직접 종료한다.
- **연결 해제…**는 해당 게임의 도구 이름, 경로와 확인 정보를 지운다. 실행 파일과 게임, 다른 게임의 연결은 그대로 둔다.

## 오류가 표시되면

| 현상 | 확인할 내용 |
| --- | --- |
| 파일을 선택할 수 없음 | 이름, 형식, 읽기 권한과 실제 위치를 확인한다. 바로 가기, 연결된 폴더, 하드 링크와 네트워크 공유 경로는 거부한다. 드라이브 문자로 매핑한 네트워크 위치는 구분할 수 없으므로 로컬 디스크를 사용한다. |
| 검토 만료 또는 파일 교체 | 검토는 5분간 한 번만 사용할 수 있다. 게임, 경로, 파일 또는 저장한 연결이 달라지면 실행을 중단한다. 도구를 업데이트했다면 새 파일을 선택하고 다시 연결한다. |
| 보안 검사 실패 또는 실행 불가 | 파일과 Defender 상태를 확인한다. Windows 기본 시스템 경로와 PowerShell을 통한 프로세스 생성 시각 확인이 필요하다. 런처가 검사 우회, 권한 상승 또는 자동 재실행을 시도하지 않는다. |
| 실행 후 즉시 종료 | 외부 도구의 기존 창으로 넘어가거나 하위 프로그램을 시작했을 수 있다. 프로세스 이름만으로 제어권을 가져오지 않는다. |
| 저장 중이거나 저장 기록을 읽지 못함 | 다른 작업이 끝난 뒤 **다시 확인**을 누른다. 남겨진 임시 파일과 손상된 기록은 자동으로 덮어쓰지 않는다. 수동 사용 안내는 연결을 읽지 못해도 볼 수 있다. |

## 저장 범위와 CLI

- [게임별 연결 기록](../packages/core/src/ocr-links.ts)은 런처 데이터의 `ocr-links/<게임 경로의 해시>.json`에 있다. 도구 경로는 평문이다. 연결을 해제해도 이전 검토를 무효화하는 빈 기록이 남는다. 게임 폴더에 설정을 쓰지 않는다.
- [실행 검토](../packages/core/src/ocr-launch.ts)는 실행 파일 앞 최대 64 KiB, 파일 식별자, 크기, 시각과 상위 폴더 식별자를 대조한다. 배포자 서명, 모든 DLL과 실행 후 동작은 확인하지 않는다. 마지막 파일 검사와 Windows의 실행 사이에 다른 프로그램이 파일을 바꿀 가능성은 남는다.
- [CLI](../packages/cli/src/ocr-launch.ts)는 `--dry-run`을 생략해도 미리보기만 한다. 연결 저장, Defender 검사, 프로세스 시작과 종료는 없다. 출력에 로컬 경로가 있으므로 공유할 때 가린다.

```powershell
indiedeck ocr-launch mort --exe 'C:\Tools\MORT\MORT.exe' --dry-run
indiedeck ocr-launch lunatranslator --exe 'C:\Tools\LunaTranslator\LunaTranslator.exe' --json
```

## 확인 근거

2026-12-30에 아래 공개 자료를 읽고 실행 방식과 독립 권한의 범위를 검토했다. 외부 코드나 배포 파일은 포함하지 않았다.

| 도구 | 참고한 공개 자료 |
| --- | --- |
| MORT 1.326 | [릴리스](https://github.com/kmonkeyhead/MORT/releases/tag/1.326) · [MIT](https://github.com/kmonkeyhead/MORT/blob/eba9837ea8cfe71b78abdd8bb0f7d6f75bdd8f00/LICENSE) · [실행 파일 프로젝트](https://github.com/kmonkeyhead/MORT/blob/eba9837ea8cfe71b78abdd8bb0f7d6f75bdd8f00/MORT/MORT.csproj#L8-L24) · [프로그램 진입점](https://github.com/kmonkeyhead/MORT/blob/eba9837ea8cfe71b78abdd8bb0f7d6f75bdd8f00/MORT/Program.cs#L47) |
| LunaTranslator | [기존 조사 버전과 라이선스](translation-tools-comparison.ko.md) · [GPL-3.0](https://github.com/HIllya51/LunaTranslator/blob/d04552d9de1b22526920ada6dc2ef1853e7fc0c6/LICENSE) · [영역 처리](https://github.com/HIllya51/LunaTranslator/blob/d04552d9de1b22526920ada6dc2ef1853e7fc0c6/src/LunaTranslator/textio/textsource/ocrtext.py#L163-L215) · [도구별 클립보드 동작](https://docs.lunatranslator.org/en/alltoolbuttons.html) |

`npm run test:ocr`로 [실행 계획](../packages/core/test/ocr-launch.test.ts), [게임별 연결과 예외](../packages/core/test/ocr-tools.test.ts), [CLI](../scripts/check-ocr-cli.mjs), [한국어·영어 데스크톱](../scripts/check-ocr-desktop.mjs)을 검사한다. 테스트 파일에는 실행 코드가 없다. 데스크톱에서는 파일 선택, 프로세스와 Defender를 모의 처리한다. 실제 프로그램 호환성, 실제 캡처와 인식 정확도는 미확인이다.
