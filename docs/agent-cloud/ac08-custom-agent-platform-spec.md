# AC-08 Custom Agent Platform 실행 규격

상태: **AC-08A~AC-08G 구현 완료, loopback Custom Agent Platform 기준선**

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
review API는 JSON으로 정규화된 manifest만 받는다. staging API도 archive를 직접
해제하지 않고 정규화된 JSON bundle과 canonical base64 file bytes만 받는다. 따라서
archive parser 취약점과 zip bomb 경계를 현재 신뢰영역에 들이지 않으며 새 dependency를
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

## 5. AC-08B staging 계약

`POST /api/agent-studio/packages/stage`는 loopback same-origin 전용, 8 MiB 제한,
no-store API다. 먼저 전체 bundle을 메모리에서 schema/policy 검증한 다음 모든 실제
file의 canonical base64, strict UTF-8, byte count와 SHA-256을 inventory와 대조한다.
manifest의 source digest는 digest/signature를 제외한 canonical semantic payload로
재계산한다.

credential 형태가 감지된 file, 누락·추가·중복 file, hash/byte drift와 비정상 UTF-8은
저장 경계를 만들기 전에 거절한다. 성공한 bytes만
`storage/agent-packages/blobs/sha256/...` 아래 content-addressed immutable blob으로
기록한다. receipt는 path/hash/byte/blob reference만 포함하고 file content나 secret
purpose를 포함하지 않는다. 같은 digest의 재시도와 재시작은 기존 blob을 다시 hash
검증한 뒤 동일 receipt를 반환한다.

이 storage는 비권위적 staging cache다. Registry, AgentDefinition, Run과 dispatch는
변경하지 않으며 모든 receipt의 `dispatchAuthorized`는 false다. authoritative publish
catalog는 AC-08C에서 Agent Host sole-writer 경계로 추가한다.

## 6. AC-08C publish와 dispatch 결합

Agent Host schema v9의 generic aggregate journal에 package별 immutable catalog를
저장한다. `publish`, `recordEvaluation`, `setDefault`는 expected version과
idempotency key를 요구하며 Agent Host가 유일한 writer다. publish는 exact staged
digest와 instruction blob을 다시 검증하고 새 `AgentDefinition` revision을 만든다.
후보 version은 평가 전에는 default가 될 수 없고 dispatch 대상도 아니다.

신규 Work의 역할 선택은 다음 중 하나의 exact digest만 허용한다.

- catalog에서 평가를 통과한 현재 default digest
- Project template 적용 시 project에 고정된 평가 통과 digest

선택한 package ID/version/digest, Agent ID/revision은 RunTask와 Attempt provenance에
snapshot으로 기록된다. default promotion이나 rollback은 이후 Run의 선택만 바꾸며
이미 생성된 RunTask snapshot을 수정하지 않는다. Host가 unavailable이면 package
Agent는 legacy fallback으로 실행되지 않고 fail closed한다.

## 7. AC-08D Agent Studio

Settings의 Agent Studio는 local package 작성, review/staging, 후보 게시, 모델 평가,
default 승격/rollback을 한 화면에서 제공한다. 사용자가 지정하는 실행 정책은 다음과
같이 Registry ID와 manifest에 version 고정된다.

- 자동 정책 또는 검증된 단일 모델, 선택적 ready Runtime 제한
- 추론 강도, fallback과 승인 정책
- 동시 작업 수, timeout, retry와 선택적 USD 예산
- Web Search와 workspace read capability

manual 모델 목록은 등록·활성·verified 상태이고 필요한 capability를 제공하는
`ModelProfile`만 표시한다. provider/runtime/model의 실제 호출은 브라우저가 아니라
서버와 Agent Host 경계를 통한다. 360px, 768px와 desktop에서 horizontal overflow와
serious/critical accessibility violation이 없어야 한다.

## 8. AC-08E evaluation gate

후보 평가는 exact package digest와 Agent revision을 다시 대조하고 immutable
instruction blob의 hash를 검증한 다음, tool이 없는 두 개의 bounded model case를
실행한다. 각 case는 최대 60초이며 response 원문 대신 SHA-256, provider/model,
latency, usage source와 사용량만 Host catalog에 기록한다. terminal evaluation 결과를
같은 idempotency key로 재요청하면 모델을 다시 호출하지 않는다. 두 case가 모두
통과해야 default 승격이 가능하다.

실제 provider가 token/cost telemetry를 제공하면 Ari Usage ledger에 각 call을
기록한다. 제공하지 않는 값은 `unavailable`이며 0이나 추정 확정값으로 만들지 않는다.

## 9. AC-08F 신뢰 Publisher와 Tool/MCP registry

Agent Host는 enabled Publisher의 Ed25519 raw public key와 enabled Tool/MCP의 논리 ID,
서버 command reference, risk, exact HTTPS origin만 저장한다. 개인 키와 credential은
이 registry에 입력하거나 저장하지 않는다. signed archive policy는 canonical manifest
payload에 대한 Ed25519 서명을 실제 검증하고 key/signature/source drift를 차단한다.
검증된 서명만 R2 package review를 받을 수 있다.

Tool/MCP 등록은 capability 승인 목록이다. package가 Tool ID를 선언했다고 runtime
설치나 credential grant가 자동으로 발생하지 않으며, server-side adapter와 별도
승인 정책이 실제 실행 가능성을 결정한다.

## 10. AC-08G 팀과 Project template

versioned Agent team template은 역할별 package ID를, Project template은 team version,
기본 Chat/Work mode, sensitivity, project instruction과 managed workspace 정책을
저장한다. 적용 전에 모든 역할이 평가 통과한 published default를 보유하는지 Host
catalog에서 검증한다. 하나라도 없으면 project를 만들지 않는다.

적용 성공 시 project에는 역할별 exact package digest와 template version이 immutable
binding으로 저장된다. 이후 global default가 변경돼도 기존 project는 고정 digest를
사용하며 export/import와 restart round-trip 후에도 binding이 유지된다.

## 11. 검증 범위

- bounded local manifest staging review와 content-free projection
- 미승인 Tool/Runtime/secret/network/workspace/R3 요청 뒤 실행 함수 호출 0
- 미검증 Ed25519 key 차단과 검증 key ID 정책
- traversal, duplicate inventory, instruction hash drift 거절
- credential-shaped field, malformed origin, hostile origin, malformed JSON과 oversized body 거절
- content-addressed blob과 restart/idempotent receipt
- 실제 file의 missing/extra/hash/byte/base64/UTF-8/credential-like 입력 선행 차단
- immutable blob 변조 시 fail closed
- Host sole-writer package/capability/template journals의 restart, CAS와 idempotency
- evaluation 실패 전 dispatch 0, 평가 통과 default와 project pin의 exact dispatch
- promotion/rollback 전후 기존 RunTask package snapshot 불변
- Ed25519 정상 서명과 key/source/signature drift 차단
- team/project template의 fail-before-create와 export/import round-trip
- Agent별 model/runtime/reasoning/approval/budget/concurrency/timeout/retry 정책
- Agent Studio desktop/tablet/mobile overflow와 접근성

핵심 검증 명령:

```text
npx vitest run src/agent-host/protocol.test.ts \
  src/agent-host/service.test.ts \
  src/agent-host/custom-agent \
  src/app/api/agent-studio \
  src/server/agent-studio \
  src/server/runtime.package-evaluation.test.ts \
  src/server/registry/service.test.ts \
  src/server/registry/dispatch-selection.test.ts \
  src/server/orchestrator.test.ts \
  src/server/data-transfer.test.ts

npm run test:e2e:fast -- tests/e2e/agent-studio.spec.ts
npm run check
```

세부 결과와 rollback은 [AC-08 최종 구현 보고서](./ac08-final-report.md)를 따른다.
현재 전체 gate는 secret scan/typecheck/Host build/lint, Vitest 170 files / 1,274
tests, Next production build와 protocol 3/schema 9 Gateway restart를 통과했다.

## 12. 의도적으로 남긴 운영 경계

- arbitrary archive를 서버에서 직접 해제하지 않는다. 이미 canonicalized된 manifest와
  file bytes만 받으므로 archive parser와 zip bomb 위험을 신뢰영역 밖에 둔다.
- Publisher 개인 키 생성·보관·서명과 MCP process/package 설치는 Ari가 자동 수행하지
  않는다. Ari는 공개 키 검증과 서버 command reference만 소유한다.
- 외부 provider의 실제 과금 canary는 사용자가 등록한 ready 모델로 명시적으로 실행한다.
  자동 검증은 격리된 model adapter를 사용하고 외부 상태를 변경하지 않는다.
- AC-07 DNS/TLS 실제 원격 canary와 opt-in remote bind는 AC-08과 분리되어 계속 보류다.
