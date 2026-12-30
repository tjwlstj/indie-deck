# 로컬 번역 서버 실행과 중지

0.1.34 · Windows · 2026-12-29

**이미 서버가 실행 중이면** 설정 → 로컬 번역 서비스에서 주소를 입력하고 **요청 미리보기 → 한 번 점검**만 사용한다. 다른 프로그램이 실행한 서버를 IndieDeck이 중지하거나 인계받지 않는다.

## 직접 실행하는 순서

1. **설정 → 로컬 번역 서비스 → 이 PC의 서버 프로그램 실행**을 펼친다. 한 번에 서버 하나를 관리한다.
2. 서비스와 포트를 정한 뒤 **파일 선택 및 미리보기**를 누른다. Ollama는 설치한 `ollama.exe`를 고른다. llama.cpp는 `llama-server.exe`와 단일 GGUF 파일을 차례로 고른다. 신뢰하는 로컬 파일만 선택한다.
3. 실행 파일, 모델, 작업 폴더, 주소, 인자와 환경 변수 변경을 검토한다. **확인 후 실행**을 눌러야 포트와 파일 검사에 들어간다. 준비 중에는 **실행 준비 취소**로 중단할 수 있다. 버튼을 누른 뒤 이미 실행된 프로세스는 별도로 중지해야 한다.
4. **프로세스 실행 중**이 표시되면 **이 주소로 점검 준비**를 누른다. 위쪽에 표시된 주소와 경로를 확인하고 **한 번 점검**을 누르면 본문 없는 GET을 한 번 보낸다. Ollama는 `/api/tags`, llama.cpp는 `/health`를 사용한다. 모델 로딩과 서버 준비에는 시간이 걸릴 수 있다. 응답 형식이 맞아도 번역 품질이나 서버 신원은 확인되지 않는다.
5. 필요할 때 **중지… → 서버 중지**를 선택한다. 해당 서버를 쓰는 다른 앱의 작업도 끊길 수 있다. 계속 쓰려면 **계속 실행**을 누른다. 런처를 닫으면 서버가 남을 수 있고 런처를 다시 시작하면 여기서 그 서버를 중지할 수 없다.

## CLI 미리보기

```powershell
indiedeck service-launch ollama 11434 --exe 'C:\Tools\ollama.exe' --dry-run
indiedeck service-launch llama.cpp 9931 --exe 'C:\Tools\llama-server.exe' --model 'C:\Models\example.gguf' --json
```

[CLI](../packages/cli/src/service-launch.ts)는 항상 미리보기만 제공한다. 실행, 포트 점유 확인, Defender 검사와 설정 저장이 없다. 출력에 선택한 경로가 있으므로 로그를 공유하기 전에 가린다. 기존 서버의 응답을 확인하려면 별도 명령인 `indiedeck local-service ollama http://127.0.0.1:11434 --check`를 쓴다.

## 예외 상황

| 표시 또는 상황 | 동작과 확인 방법 |
| --- | --- |
| 포트가 사용 중 | 기존 프로세스는 그대로 둔다. 이미 필요한 서버라면 응답을 점검하고, 새로 실행하려면 다른 포트를 선택한다. |
| 파일을 다시 선택하라는 안내 | 검토는 한 번만 사용할 수 있고, 검사 시간을 포함해 5분간 유효하다. 경로·파일 변경, 시간 만료, 창 새로고침 후에는 다시 검토한다. |
| 검사 실패 | [기존 검사기](../packages/desktop/src/security-scanner.ts)의 Defender 상태, 파일 접근 가능 여부와 크기를 확인한다. 한 파일당 기본 20 GiB 한도와 엔진 호출 제한 시간 15분이 있다. 서버 실행 검토가 먼저 만료될 수 있다. 검사를 생략해 실행하는 경로는 제공하지 않는다. |
| 실행 지원 불가 또는 상태 확인 불가 | 데스크톱은 시스템 루트가 `C:\Windows`이고 기본 Windows PowerShell로 프로세스 생성 시각을 읽을 수 있어야 한다. 실행 전에 런처 자신의 시각 조회부터 확인한다. |
| 소유권 미확인 또는 중지 시간 초과 | 서버가 계속 실행 중일 수 있다. 임의의 PID나 포트로 재시도하지 않는다. 해당 프로그램에서 실행 상태를 확인한다. 기존 자식의 종료를 관찰하면 대기 상태로 돌아간다. |
| 실행 직후 종료 또는 응답 없음 | 선택한 설치본의 지원 옵션, 모델 형식·메모리와 포트를 점검한다. 자동 재실행, 모델 다운로드와 외부 서비스로의 전환은 없다. |

## 검토 범위

- [실행 계획](../packages/core/src/service-launch.ts)은 Windows 절대 경로와 일반 파일을 요구한다. UNC, 링크 경로와 하드링크, 이름이 분할 모델 형식인 파일을 거절한다. 드라이브 문자만으로 네트워크 매핑을 구별할 수 없으므로 로컬 디스크를 선택한다.
- 미리보기에서 파일 내용을 읽는 범위는 실행 파일 앞 최대 64 KiB와 모델 앞 24바이트다. PE x64·ARM64와 GGUF 2·3의 기본 형식을 확인한다. 실행 전에는 [검사 결과](../packages/desktop/src/security-controller.ts)를 요구하며 부모 경로, 파일 식별자, 크기, 시각과 헤더를 재확인한다. 이 절차는 배포자 서명이나 모든 종속 DLL의 검증을 대신할 수 없다. 마지막 확인 직후 파일이 바뀔 가능성도 남는다.
- [실행 어댑터](../packages/desktop/src/managed-service-windows.ts)는 셸 없이 선택한 프로그램을 그 폴더에서 시작한다. Windows 기본 환경 변수 일부와 검토한 변경만 전달한다. 게임 경로·문장·번역 API 키를 인수로 넘기지 않는다. 외부 프로그램은 사용자의 파일과 네트워크에 접근할 수 있다. 옵션의 실제 동작은 설치한 버전에 달려 있다.
- Ollama는 `serve`, `OLLAMA_HOST=127.0.0.1:<포트>`, `OLLAMA_NO_CLOUD=1`, `OLLAMA_NOPRUNE=1`을 사용한다. llama.cpp는 `--model <파일> --host 127.0.0.1 --port <포트> --offline --no-webui`를 사용한다. 검토 화면은 경로를 보여 주며 실행 상태 알림에는 경로와 PID를 싣지 않는다.
- [실행 상태 관리](../packages/desktop/src/managed-service.ts)는 검사 전후에 지정한 주소만 잠시 바인딩한다. 확인 직후 다른 앱이 포트를 쓸 수 있으므로 포트 점유와 응답을 프로세스 소유권의 근거로 사용하지 않는다. 실행 성공 직후 운영체제의 생성 시각을 기록한다. 중지할 때 같은 세션, 원래 자식 객체, PID, 생존 상태와 생성 시각을 다시 확인한다. 기존 서비스, 다른 자식과 하위 프로세스 전체를 종료하지 않는다. Windows에서 자식에 대한 종료 요청은 강제 종료이며 종료 이벤트를 기다린다. [Windows 프로세스 식별자와 핸들](https://learn.microsoft.com/en-us/windows/win32/procthread/process-handles-and-identifiers), [.NET 시작 시각](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.process.starttime), [Node.js 자식 프로세스 종료](https://nodejs.org/api/child_process.html#subprocesskillsignal)

## 근거와 재현

2026-12-29에 확인한 공개 원본에서 인자와 환경 변수만 참고했다. [기능·라이선스 비교](translation-tools-comparison.ko.md)와 [점검 경로·릴리스 근거](translation-development-plan.ko.md#p1--선택형-로컬-번역-연결과-외부-프로세스)를 함께 참조한다. 외부 실행 파일, 코드와 모델은 배포물에 추가하지 않았다.

- Ollama `7da54c3` · [serve](https://github.com/ollama/ollama/blob/7da54c38045dcf2113f5f97f639d78d302b15311/cmd/cmd.go#L2709), [환경 변수](https://github.com/ollama/ollama/blob/7da54c38045dcf2113f5f97f639d78d302b15311/envconfig/config.go#L336-L346)
- llama.cpp `4855bef` · [모델과 오프라인 실행](https://github.com/ggml-org/llama.cpp/blob/4855beff56b2e741b77ff71b808f42189af8df03/tools/server/README.md#L102-L114), [서버 옵션](https://github.com/ggml-org/llama.cpp/blob/4855beff56b2e741b77ff71b808f42189af8df03/tools/server/README.md#L200-L220), [인자 처리](https://github.com/ggml-org/llama.cpp/blob/4855beff56b2e741b77ff71b808f42189af8df03/common/arg.cpp#L4199)

`npm run test:managed-service`는 임시 파일과 프로필에서 공통 계획·상태·취소, 빌드된 CLI와 한·영 Electron을 확인한다. Windows 생성 시각과 실제 종료는 검사에서 직접 만든 일회용 Node 자식 하나로 검증한다. 화면 검사는 실행 파일 선택, Defender와 프로세스를 모의 처리한다. 실제 Ollama·llama.cpp 설치본과 GGUF 적재, GPU 사용량, 실시간 번역 및 실시간 Defender 동작은 이번 검사 범위 밖이다.
