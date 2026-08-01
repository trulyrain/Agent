# AC-08 Custom Agent Platform 실행 규격

상태: **AC-08A package manifest·정책 review 구현, 설치·publish·dispatch 비활성**

기준일: 2026-08-02

## 1. 목표

AC-08은 사용자가 맞춤형 Agent를 만들거나 가져오되, package가 선언한 instruction,
Tool, Runtime capability, secret, network와 workspace 권한을 Ari의 중앙 정책보다
확대하지 못하게 한다. package 입력이나 UI 선택은 권한 부여가 아니다.

기존 AgentDefinition revision 기반선은 보존한다. 사용자 Agent 저장은 새 revision을
만들고 이전 Run의 Agent/model/runtime/workspace snapshot은 바꾸지 않는다. 과거
revision 복원도 기존 객체를 다시 활성화하지 않고 새 revision을 생성한다.

## 2. 단계

```text
AC-08A manifest + policy review
  -> AC-08B content-addressed bundle staging + scanner
  -> AC-08C publish/default promotion/rollback + dispatch binding
  -> AC-08D Agent Studio UI
  -> AC-08E evaluation dataset/benchmark/canary
  -> AC-08F signed MCP/tool registry
  -> AC-08G Project/Agent team templates
```

각 단계는 이전 단계의 부정 테스트가 통과해야 시작한다.

## 3. AC-08A manifest 계약

`src/core/agent-package.ts`의 schema v1은 다음 항목만 받는다.

- package ID, semantic version, 표시 이름, publisher ID
- local-folder 또는 Ed25519 서명 archive의 source digest
- 역할과 `instructions.md`의 SHA-256/byte count
- model/runtime capability 요청
- Tool ID, 논리적 secret requirement ID, exact HTTPS network origin
- workspace access, risk, concurrency, timeout, retry와 선택적 budget
- 허용된 package-relative 파일과 SHA-256/byte count inventory

절대경로, `..`, backslash, control character, 중복 경로, 64 MiB 초과 inventory,
instruction hash drift와 schema 밖 credential 필드는 parsing 단계에서 거절한다.
현재 API는 JSON으로 정규화된 manifest만 받는다. `agent.yaml` archive 해제와 YAML
parser는 AC-08B의 bounded staging 뒤에 추가하며 이번 단계에는 새 dependency를
도입하지 않는다.

## 4. 서버 소유 review 정책

`POST /api/agent-studio/packages/review`는 loopback same-origin 전용, 256 KiB 제한,
no-store read-only API다. browser가 grant policy를 보내지 못하고 서버가 다음 현재
기준선을 고정한다.

- unsigned local-folder는 canary 후보 review만 허용
- 등록 Tool은 `web-search`만 인정
- Runtime capability는 chat/json/tools/workspace-read만 인정
- secret/network grant 없음
- workspace는 none/read만 허용
- 최대 risk R1

미등록 Tool, Runtime capability, secret, network, workspace 또는 risk 요청은 각각
구조화 issue로 반환한다. secret purpose는 browser response에 포함하지 않는다.
서명 archive는 key ID가 서버 검증 목록에 없으면 차단한다.

`staging-eligible`은 archive/file bytes 검증 단계로 진입할 수 있다는 뜻일 뿐,
설치, canary, publish 또는 dispatch 승인이 아니다. 모든 review 응답의
`dispatchAuthorized`는 `false`다. AC-08C에서 exact package digest와 Agent revision,
evaluation result, 사용자 승인을 결합하기 전에는 실행할 수 없다.

## 5. 현재 검증

- bounded local manifest staging review와 content-free projection
- 미승인 Tool/Runtime/secret/network/workspace/R3 요청 뒤 실행 함수 호출 0
- 미검증 Ed25519 key 차단과 검증 key ID 정책
- traversal, duplicate inventory, instruction hash drift 거절
- credential-shaped field, malformed origin, hostile origin, malformed JSON과 oversized body 거절

집중 명령:

```text
npx vitest run src/core/agent-package.test.ts \
  src/app/api/agent-studio/agent-package-routes.test.ts

2 files / 9 tests passed
```

전체 저장소 게이트도 통과했다.

```text
npm run check

secret scan, typecheck, Agent Host build, full lint passed
Vitest 163 files / 1,246 tests passed, 1 file / 1 test skipped
Next.js production build passed
Gateway restart: protocol 3 / schema 9, Host identity·PID·lease stable
```

## 6. 미완료와 다음 묶음

- archive/file content를 아직 받거나 저장하지 않는다.
- signature bytes를 cryptographically verify하지 않는다.
- package를 AgentDefinition revision으로 publish하지 않는다.
- evaluation/canary를 실행하지 않는다.
- 기존 Work/Chat dispatch는 package review 결과를 소비하지 않는다.
- Agent Studio UI, MCP registry와 template은 없다.

따라서 AC08-01/03은 기존 immutable Agent revision/rollback 기반만 보유하며 package
publish acceptance는 미완료다. AC08-02도 package 입력 경계의 선행 부정 근거일 뿐,
실제 dispatch 결합 전에는 완료로 표시하지 않는다.

다음 AC-08B는 임시 격리 디렉터리에서 archive size/count/path를 먼저 검사하고,
content-addressed blob을 만든 뒤 manifest inventory와 실제 bytes를 대조한다. 실패한
staging은 Registry를 변경하지 않으며 source, log와 browser에 private content나
secret을 남기지 않는다.
