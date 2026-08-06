# Ari 수동 테스트 실행서 — AC-10F-S7 기준선

작성 기준: 2026-08-06, Host `0.4.7-ac10f-s7`, RPC protocol v6, DB schema v10

## 1. 목적과 범위

이 문서는 실제 사용자 PC에서 Ari Web의 현재 기준선을 사람이 직접 확인하기 위한
재현 가능한 시나리오다. 기본 시나리오는 모델 호출 없이 실행할 수 있고, 실제
Provider token을 사용하는 항목은 **선택형 canary**로 분리한다.

현재 수동 확인 대상은 다음과 같다.

- loopback Web/Agent Host 기동과 재시작
- Settings modal, 모델 공급자와 Agent 구성
- Project, Chat/Work 대화, 최근 대화와 보관함
- 등록·ready 모델과 추론 강도 선택
- 관리 workspace와 linked-folder의 읽기 전용 파일 탐색/미리보기
- Schedule 생성, preview, 수정, 활성화, 일시정지, 보관, 복원과 이력
- page-open 알림 설정과 반응형/키보드 UI
- 선택한 모델의 짧은 Chat 및 Work 실행 canary

다음 항목은 아직 통과를 기대하면 안 되며 이번 수동 테스트에서 제외한다.

- 실제 Provider를 이용한 예약 Work 자동 실행 전체 결합
- process hard-kill 뒤 stale maintenance lock/link-gap 자동 복구
- background approval, native OS toast와 Ari 페이지가 닫힌 상태의 push
- 예산 예약/hard stop과 `public`/`confidential` Schedule
- DNS/TLS가 필요한 원격 브라우저 접속
- merge, deploy, delete 또는 승인하지 않은 Forge 원격 쓰기

## 2. 안전 원칙

1. Ari가 사용 중인 PowerShell에서 `Ctrl+C`로 종료하고 같은 launcher를 중복 실행하지 않는다.
2. 실제 credential, API key, authorization header와 CLI token을 화면 캡처나 오류 보고서에 넣지 않는다.
3. DB schema/maintenance 오류가 나오면 재시도를 중단한다. `.offline-maintenance.lock`,
   `.restore`, `.displaced`, SQLite `-wal/-shm/-journal`을 수동으로 삭제하거나 이름을 바꾸지 않는다.
4. Schedule은 먼 미래 시각으로 만들고 상태 전이 확인 직후 일시정지한다.
5. 실제 모델 canary는 한 문장씩만 실행한다. 응답 실패를 여러 번 반복 호출하지 않는다.
6. GitHub/GitLab push, PR/MR, terminal과 파일 쓰기는 이 실행서의 기본 범위에 포함하지 않는다.

## 3. 시작 전 점검

저장소 루트의 일반 PowerShell에서 실행한다.

```powershell
node --version
npm --version
git status --short --branch
Get-NetTCPConnection -LocalPort 3100,3210 -State Listen -ErrorAction SilentlyContinue
npm run check:fast
```

판정:

- Node는 `20.9.0` 이상이어야 한다.
- 3100/3210에 기존 Ari가 표시되면 해당 launcher 터미널에서 먼저 종료한다.
- `check:fast`가 실패하면 수동 기능 시험보다 실패 항목을 먼저 기록한다.
- Git 변경이 있으면 사용자 작업인지 확인하고 삭제하거나 reset하지 않는다.

Codex 모델을 실제 호출할 예정일 때만 서버 PC에서 추가 확인한다.

```powershell
Get-Command codex -CommandType Application
codex --version
codex login status
Get-Service AriRuntimeBroker
node .\scripts\test-windows-runtime-broker-service.mjs
```

`codex login status`는 로그인 상태여야 하고 Runtime Broker 서비스는 `Running`이어야
한다. probe가 실패하면 실제 Codex canary만 건너뛰고 UI/CRUD 테스트는 계속할 수 있다.

## 4. 서버 기동

```powershell
npm run dev:agent-cloud
```

launcher 터미널을 닫지 않은 채 브라우저에서 다음 주소를 연다.

- Ari Web: `http://127.0.0.1:3100`
- Agent Host health는 Web이 private RPC로 확인하며 브라우저에서 직접 조작하지 않는다.

통과 조건:

- Web과 Agent Host가 ready가 된 뒤 페이지가 열린다.
- 브라우저 console에 반복적인 HMR WebSocket 오류가 없다.
- 새로고침 후에도 Project와 대화가 유지된다.
- schema mismatch, maintenance lock 또는 Host 조기 종료가 없다.

Host 기동 실패 시 서버 로그와 발생 시각만 기록하고 중단한다. 사용자 DB를 직접
수정하거나 v10 upgrade/rollback을 임의로 실행하지 않는다.

## 5. 기본 수동 테스트 시나리오

각 단계에서 `[ ]`를 `[x]`로 바꾸고 실패하면 `F-번호`를 부여한다.

### M01 — 화면 골격과 Settings modal

- [ ] 초기 화면에서 브라우저 전체 세로 스크롤 때문에 composer가 화면 밖으로 밀리지 않는다.
- [ ] 좌측, 대화, 우측 패널이 각각 필요한 경우에만 독립적으로 스크롤된다.
- [ ] 각 패널의 고정 header와 하단 composer가 스크롤 중에도 유지된다.
- [ ] 좌측 하단 Settings를 누르면 페이지 이동 없이 modal이 열린다.
- [ ] Settings의 닫기 버튼, `Esc`, 바깥 영역 닫기가 동작하고 원래 버튼으로 focus가 돌아온다.
- [ ] `360px`, `768px`, desktop 폭에서 중요한 버튼이 겹치거나 잘리지 않는다.

### M02 — 공급자와 Agent 설정

경로: `Settings → 공급자 및 Agent`

- [ ] `모델 공급자`에는 사용자가 등록한 연결만 일반 공급자로 표시된다.
- [ ] 등록된 공급자를 누르면 현재 안전한 설정값을 수정할 수 있다.
- [ ] 저장된 credential 원문은 다시 표시되지 않는다.
- [ ] CLI 공급자는 설치, 로그인, catalog 상태를 별도 단계로 보여준다.
- [ ] 연결 후 서버가 발견한 모델과 지원 추론 강도를 선택할 수 있다.
- [ ] `Agent 구성`에서 Main, Research, Coder, Verifier 등 Agent별 모델 정책을 열 수 있다.
- [ ] manual 정책은 등록·ready 모델만 선택할 수 있고 auto 정책은 모델을 강제하지 않는다.
- [ ] 저장 후 Settings를 닫아도 composer catalog가 새로고침된다.

실패 판정 예:

- 등록하지 않은 공급자가 composer에서 선택 가능
- `ready` 공급자가 composer에 나타나지 않는데 이유도 표시되지 않음
- 공급자/Agent 행 또는 저장/취소 버튼이 무반응

### M03 — Project와 대화 session

1. `Manual QA 2026-08-06` Project를 하나 만든다.
2. Project 전용 새 대화 아이콘으로 Chat 대화를 만든다.
3. 같은 Project에서 Work 새 대화를 하나 더 만든다.

체크리스트:

- [ ] Project 목록은 기본 collapse이고 마지막 사용 Project가 선택된다.
- [ ] Project에 pointer를 올릴 때만 프로젝트 설정과 새 대화 버튼이 보인다.
- [ ] Project 이름을 눌러도 의도치 않은 새 대화가 생기지 않는다.
- [ ] 최근 대화가 해당 Project 아래에 표시된다.
- [ ] 대화를 바꾸면 해당 session의 메시지만 표시된다.
- [ ] 새로고침과 다른 Project 왕복 뒤에도 선택 대화와 이력이 유지된다.
- [ ] Chat/Work 모드는 기존 대화 중간에 변경되지 않고 새 대화로 분리된다.
- [ ] 대화를 보관했다 복원하면 복원된 Project/대화로 이동한다.

### M04 — 모델 picker와 추론 강도

- [ ] composer 우측 picker에는 등록·활성·ready 공급자만 보인다.
- [ ] 공급자 → 모델 → 추론 강도의 계층이 짧고 명확하게 열린다.
- [ ] 선택된 pill에 공급자, 모델과 추론 강도가 함께 표시된다.
- [ ] 모델을 바꾸면 지원되는 추론 강도만 보통 또는 마지막 값으로 유지된다.
- [ ] 다른 대화로 왕복하면 각 대화의 선택과 실제 응답 provenance가 섞이지 않는다.
- [ ] 사용 불가 모델에는 선택 불가 원인이 표시된다.
- [ ] 모델 선택 popup은 `Esc`와 바깥 클릭으로 닫히고 focus가 복원된다.

### M05 — Workspace와 파일 미리보기

Project 설정에서 서버 PC의 테스트용 로컬 폴더를 읽기 전용으로 연결한다. 민감한
폴더, 사용자 profile 전체 또는 credential 폴더는 선택하지 않는다.

- [ ] Project 파일 browser에서 연결한 폴더의 트리가 보인다.
- [ ] Markdown, JSON과 지원 텍스트 파일을 선택하면 우측 확장 panel에서 미리보기가 열린다.
- [ ] 여러 파일은 탭으로 구분되고 탭을 개별적으로 닫을 수 있다.
- [ ] 긴 경로/파일명에서도 layout이 깨지지 않는다.
- [ ] linked-folder에는 rename/write/delete/upload control이 제공되지 않는다.
- [ ] 새로고침 후에도 Project와 workspace 연결이 유지된다.

### M06 — Schedule 생성과 preview

사전 조건: 활성 Project, 활성 Work 대화, 등록·평가가 끝난 Agent/model 구성이 있어야
한다. 좌측 `예약 업무` 또는 Workbench의 `Schedules`를 연다.

1. `Manual QA 예약`을 만든다.
2. 실행 시각은 최소 1시간 뒤로 지정한다.
3. 저장 전 preview를 확인하고 저장한다.

- [ ] Project와 Work 대화가 명시적으로 선택된다.
- [ ] preview는 서버 평가 시각과 timezone, 다음 실행 시각을 표시한다.
- [ ] 저장된 새 Schedule은 항상 `일시정지` 상태다.
- [ ] 저장만으로 Provider 호출, Run 또는 queue 실행이 시작되지 않는다.
- [ ] 상세 화면에 고정된 Agent/Provider/Runtime/model 이름과 revision 요약이 보인다.
- [ ] 내부 ID, hash, request 원문과 로컬 절대 경로는 상세 화면에 노출되지 않는다.
- [ ] 페이지 새로고침 뒤에도 목록, 상세와 상태 이력이 유지된다.

### M07 — Schedule 수정·상태 전이

- [ ] 일시정지 Schedule의 이름과 실행 시각을 수정해도 일시정지 상태가 유지된다.
- [ ] 일반 수정은 기존 고정 Agent 구성을 유지한다.
- [ ] `현재 구성으로 다시 고정`을 명시적으로 선택할 때만 Agent/model revision이 갱신된다.
- [ ] 활성화 확인 dialog가 뜨고 확인 후 미래 `다음 실행`이 표시된다.
- [ ] 즉시 일시정지하면 새로운 occurrence가 enqueue되지 않는다.
- [ ] 활성 상태에서는 수정/보관이 제한되고 이유가 표시된다.
- [ ] 두 탭에서 같은 Schedule을 열어 한쪽에서 먼저 변경하면 다른 탭의 stale 변경은 `409`로 거절되고 초안이 유지된다.

### M08 — Schedule 보관과 S7 복원

1. Schedule이 일시정지인지 확인하고 보관한다.
2. 상태 필터를 `보관`으로 바꿔 해당 Schedule을 선택한다.
3. `복원`을 누르고 확인 dialog를 승인한다.

- [ ] 보관된 Schedule은 현재 목록에서 사라지고 보관 목록에 나타난다.
- [ ] 복원 dialog에 `일시정지로 복원`, `자동 실행 안 함`이 명시된다.
- [ ] 복원 후 UI가 현재 목록으로 전환하고 해당 Schedule 상세를 선택한다.
- [ ] 복원 상태는 `일시정지`이며 `다음 실행`과 새 queue job이 생기지 않는다.
- [ ] trigger, 업무 지시, 고정 Agent 구성과 마지막 실행 metadata가 유지된다.
- [ ] 이력에 `보관`, `보관에서 복원`이 순서대로 보인다.
- [ ] 복원 후 미래 시각으로 다시 활성화하면 `보관 복원 후 활성화` provenance가 보인다.
- [ ] 마지막 확인 뒤 다시 일시정지해 우발적인 실제 실행을 막는다.

### M09 — lifecycle 차단과 복구

- [ ] 활성 또는 일시정지 Schedule이 연결된 Project/대화를 보관하려 하면 정확한 차단 이유가 나온다.
- [ ] Schedule을 먼저 보관하면 Project/대화 lifecycle 작업을 다시 수행할 수 있다.
- [ ] Project/대화를 복원한 뒤 보관 Schedule을 복원하면 현재 scope를 다시 확인하고 일시정지로 돌아온다.
- [ ] 연결 Project/대화가 여전히 보관된 상태라면 Schedule 복원이 `409`로 거절된다.

### M10 — 알림, 새로고침과 정상 종료

- [ ] 알림 Settings는 page-open browser 알림만 지원한다고 정확히 표시한다.
- [ ] native/closed-page 알림은 동작하는 control처럼 보이지 않는다.
- [ ] Inbox를 열고 닫아도 Chat composer와 Schedules가 유지된다.
- [ ] 요청 진행 중 새로고침하면 durable Run/Task 상태가 복원된다.
- [ ] launcher 터미널에서 `Ctrl+C` 후 Web과 Host가 종료된다.
- [ ] 다시 `npm run dev:agent-cloud`를 실행하면 Project/대화/Schedule 이력이 복원된다.

## 6. 선택형 실제 모델 canary

이 단계부터 실제 token/구독 한도를 사용한다. 기본 시나리오가 모두 통과하고 사용할
Provider 하나만 선택한 뒤 진행한다.

### C01 — 짧은 Chat 호출

Chat 대화에서 사용할 모델과 추론 강도를 고르고 다음 한 문장만 보낸다.

```text
설명 없이 정확히 ARI-CANARY-0806만 답해줘.
```

- [ ] 진행 상태와 경과 시간이 표시된다.
- [ ] 대기 중 중지 버튼으로 취소할 수 있다. 취소 시험은 별도 한 번만 한다.
- [ ] 성공 응답의 실제 Provider/model/reasoning이 선택값과 일치한다.
- [ ] 새로고침 후 메시지와 실행 provenance가 유지된다.
- [ ] 실제 usage가 제공되면 측정 출처와 함께 보이고, 없으면 `측정 불가` 또는 `unavailable`이다.

PC 정보 요청은 server-tool 경로로 분기될 수 있으므로 모델 호출 확인 문장으로 사용하지
않는다.

### C02 — 최소 Work 오케스트레이션

별도 Work 대화에서 다음처럼 범위가 작은 읽기 전용 요청을 한 번 보낸다.

```text
등록된 Research Agent에게 현재 프로젝트의 README 제목만 확인하게 하고,
Verifier Agent가 그 제목을 한 번 검증한 뒤 Ari가 한 줄로 결과를 정리해줘.
파일은 수정하지 마.
```

- [ ] Main Agent가 바로 답한 것인지 하위 Agent를 실행한 것인지 우측 panel에서 구분된다.
- [ ] 실행된 Task마다 Agent 역할, Provider, model, reasoning과 상태가 보인다.
- [ ] Research → Verifier → Main 결과가 같은 대화 Run에 기록된다.
- [ ] 최종 답변과 완료 card가 일치하며 실패를 성공으로 표시하지 않는다.
- [ ] 이전 대화로 이동하면 해당 대화의 Agent 진행 이력만 보인다.

## 7. 즉시 중단해야 하는 조건

- DB schema, migration, maintenance lock, backup/restore 오류
- 등록하지 않은 Provider가 실제 호출됨
- 선택 모델과 실제 실행 provenance 불일치
- Schedule 복원 직후 자동 실행 또는 queue 생성
- credential/API key가 browser response, console, 서버 로그나 UI에 노출
- Project/Thread가 다른 대화의 메시지, Run 또는 Agent 이력을 표시
- 중지 요청 뒤 Provider 재호출이나 외부 쓰기가 계속됨

이 경우 같은 요청을 반복하지 말고 서버를 정상 종료한 뒤 아래 형식으로 기록한다.

## 8. 실패 기록 양식

```text
실패 ID: F-001
시나리오: M08 / 4번
발생 시각과 timezone:
브라우저 주소:
Project / 대화 / Schedule 표시 이름:
선택 Provider / model / reasoning: (credential 제외)
예상 결과:
실제 결과:
HTTP method / path / status: (authorization header 제외)
서버 오류 첫 줄과 correlation ID: (원문 prompt·path·token 제외)
새로고침 후 상태:
재현 횟수: 1회 / 반복됨
첨부: 화면 캡처, redacted console/network log
```

## 9. 최종 판정표

| 영역 | 필수 시나리오 | 판정 |
|---|---|---|
| 기동/복구 | 시작 전 점검, M10 | 미실행 / 통과 / 실패 |
| UI/접근성 | M01 | 미실행 / 통과 / 실패 |
| Provider/Agent 설정 | M02 | 미실행 / 통과 / 실패 |
| Project/대화 | M03 | 미실행 / 통과 / 실패 |
| 모델 선택 | M04 | 미실행 / 통과 / 실패 |
| Workspace/파일 | M05 | 미실행 / 통과 / 실패 |
| Schedule CRUD/preview | M06~M07 | 미실행 / 통과 / 실패 |
| Schedule 보관/복원 | M08~M09 | 미실행 / 통과 / 실패 |
| 실제 Chat | C01, 선택 | 미실행 / 통과 / 실패 |
| 실제 Work/Agent | C02, 선택 | 미실행 / 통과 / 실패 |

필수 M01~M10이 모두 통과해도 AC-10 전체 완료를 의미하지 않는다. 실제 예약 Provider
결합과 AC-10G hard-kill/clock/budget/secret 운영 gate는 별도 구현·검증 대상이다.
