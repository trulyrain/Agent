# Ari 모델 제공자·Agent 오케스트레이션 구현 계획

상태: **구현 계획 확정, AC-02 이후 실행 대기**  
작성일: 2026-07-16  
기준선: AC-01 Registry/Workspace 완료

## 1. 목표 사용자 흐름

이 계획의 완료 기준은 다음 흐름이 UI 설정에만 머무르지 않고 실제 서버 실행까지 관통하는 것이다.

1. 사용자가 Ari의 Settings modal을 연다.
2. `모델 제공자`에서 기존 연결을 수정하거나 새 연결 wizard를 시작한다.
3. 외부 API, Codex, Gemini CLI, Claude/Claude Code, Antigravity 또는 허용된 확장 type을 선택한다.
4. type별 서버 검증을 통과한 설정과 credential을 저장하고 연결을 시험한다.
5. 서버가 모델을 발견하거나 사용자가 model ID를 명시해 검증한다.
6. `Agents`에서 Main, 품질, 코드, 테스트, 기획, 배포, 사용량, 아키텍처 등의 역할을 등록한다.
7. 각 Agent에 모델을 직접 고르거나 `자동 선택` 정책을 배정한다.
8. 새 대화를 Chat 또는 Work로 만들고 설정을 종료한다.
9. Chat에서는 선택한 Main 모델이 직접 응답한다.
10. Work에서는 Main Agent가 직접 답하거나 하위 Agent Task DAG를 만든다.
11. 하위 Agent 상태와 실제 Provider/runtime/model/usage가 오른쪽 패널에 표시된다.
12. 완료 결과를 Main Agent가 합성하고, 사용자의 수정 지시는 같은 대화의 새 revision Run으로 기록한다.
13. 다른 대화를 선택하면 그 대화의 Run, Agent, Task, Attempt, 사용량 이력이 복원된다.

## 2. 현재 구현과의 차이

AC-01은 다음 기반을 이미 제공한다.

- versioned `ProviderConnection`, `ModelProfile`, `RuntimeProfile`, `AgentDefinition`, `AgentSession`
- Settings Registry CRUD와 partial-health probe
- Run별 `ExecutionSnapshot`
- 환경변수 기반 adapter와 Registry seed
- 서버 소유 workspace와 read-only 파일 브라우저

그러나 다음은 아직 구현되지 않았다.

- Settings에서 입력한 credential을 OS secret store에 저장하는 set-only 흐름
- 사용자 Registry record를 실제 Provider adapter로 hot-activate하는 factory
- Gemini CLI와 Claude Code의 실제 dispatch, 지속형 CLI session
- 역할별 Agent를 Work scheduler가 깨우는 내구성 있는 orchestration
- 대화 생성 후 Chat/Work mode를 서버에서 불변으로 강제하는 계약
- refresh/restart 후에도 유지되는 하위 Agent 진행상태와 실행 provenance

따라서 AC-01 화면에 Provider나 Agent가 보이는 것만으로 실제 호출 가능 상태라고 판정하지 않는다.

## 3. 제품과 아키텍처 결정

### 3.1 UI의 `모델 제공자`와 서버 객체

사용자에게는 하나의 `모델 제공자` 목록을 제공하지만 서버 내부 계약은 분리한다.

| UI type | 서버 객체 | 인증/실행 방식 |
|---|---|---|
| OpenAI-compatible 외부 API | `ProviderConnection` | fixed-origin HTTPS + API credential |
| OpenAI API | `ProviderConnection` | 공식 origin + API credential |
| Gemini API | `ProviderConnection` | 공식 origin + API credential |
| Anthropic API | `ProviderConnection` | 공식 origin + API credential |
| Codex | `RuntimeProfile` | 서버 PC의 Codex CLI 로그인 |
| Gemini CLI | `RuntimeProfile` | 서버 PC의 Gemini CLI 로그인 |
| Claude Code | `RuntimeProfile` | 서버 PC의 Claude Code CLI 로그인 |
| Antigravity | `RuntimeProfile` | 공식 CLI/SDK 또는 검증된 server adapter |
| Custom CLI | `RuntimeProfile` | 서버가 승인한 executable과 argv template |

Desktop UI cookie 재사용이나 화면 자동화로 구독을 우회하지 않는다. CLI 로그인은 해당 제품이 공식적으로 제공하는 인증 경계를 그대로 사용한다.

### 3.2 credential 경계

- 첫 구현은 Windows Credential Manager 또는 DPAPI-backed secret store를 사용한다.
- Browser는 credential을 set-only endpoint로 한 번 전달할 수 있지만, 이후 어떤 API도 원문을 반환하지 않는다.
- Registry에는 `secretRef`, 구성 여부, 마지막 교체 시각만 저장한다.
- 저장·probe·호출의 오류, argv, event, transcript에 credential을 포함하지 않는다.
- credential 변경은 기존 실행 snapshot을 바꾸지 않으며, 새 dispatch부터 새 revision을 사용한다.
- CLI type은 비밀번호를 Ari에 입력하지 않는다. Ari는 로그인 상태만 probe하고 실제 로그인은 서버 PC에서 사용자가 수행한다.

### 3.3 Provider 활성화

- 저장된 Registry revision으로 `AdapterFactory`가 실행 adapter를 만든다.
- `ProviderController`가 `save -> secret resolve -> probe -> model discovery -> activate` 상태 전이를 소유한다.
- 활성 상태는 `draft | needs-secret | probing | ready | degraded | unavailable | disabled`로 구분한다.
- 저장에 성공했더라도 probe 또는 model 검증에 실패하면 Chat 선택 목록에는 `사용 불가`로 표시한다.
- 설정 저장 후 서버 재시작 없이 catalog를 다시 만들되, 이미 실행 중인 Run은 기존 adapter revision을 유지한다.
- provider 하나의 timeout/실패가 다른 provider와 core Chat을 중단하지 않는다.

### 3.4 Agent와 자동 모델 선택

Agent role type은 확장 가능한 ID로 전환하고 다음 built-in template을 제공한다.

- `main`
- `quality-verifier`
- `coder`
- `tester`
- `planner`
- `deployment`
- `usage-monitor`
- `architect`
- `researcher`
- `analyst`
- `synthesizer`
- `custom`

각 Agent는 `manual` 또는 `auto` 모델 선택 mode를 가진다.

- `manual`: 허용된 Provider/runtime와 model을 명시한다.
- `auto`: capability, 정보 민감도, tool/workspace 요구, 품질 tier, quota, 비용, latency, reliability, 현재 health를 hard constraint와 score로 평가한다.
- hard constraint를 만족하는 모델이 없으면 임의 fallback하지 않고 실행 전 차단한다.
- 동점은 versioned policy의 안정적인 tie-breaker로 결정한다.
- Agent definition 수정은 새 version을 만들며 기존 Run의 session/snapshot은 불변이다.

Main Agent는 하나의 고정 모델이 아니다. 선택한 Main Agent LLM은 계획 또는 답변을 제안하고, Ari의 결정론적 validator/scheduler가 mode, 권한, 예산, 경로, 동시성, 승인과 재시도를 통제한다.

### 3.5 Chat/Work 대화 계약

- `Thread.mode`는 생성 시 `chat | work`로 정하고 이후 변경할 수 없다.
- 기존 대화 composer에는 mode 전환 control 대신 잠긴 mode badge를 표시한다.
- 새 대화 버튼은 mode 선택 dialog를 열며, mode 변경은 새 대화 생성으로만 수행한다.
- 빈 대화라도 mode patch는 허용하지 않는다. 잘못 만들었으면 새 대화를 만든다.
- 모델/추론 강도 변경은 대화 중 허용하며 `다음 메시지부터 적용`한다.
- 각 메시지/Run은 요청값과 실제 resolved Provider/runtime/model/reasoning/Agent revision을 snapshot으로 남긴다.

Chat mode는 Main Agent의 직접 응답만 허용한다. 명시적으로 허용된 동기식 read-only tool은 permission policy 아래 사용할 수 있지만 하위 Agent DAG를 만들지 않는다.

Work mode는 Main Agent가 구조화된 결정 중 하나를 반환한다.

- `answer_directly`: 하위 Agent가 필요 없는 답변
- `delegate`: 검증 가능한 Task DAG와 필요한 Agent role 제안
- `request_clarification`: 사용자 정보가 없으면 진행 중지
- `request_approval`: 권한 또는 외부 side effect 승인 대기

### 3.6 Work 실행과 최종 합성

1. 사용자 메시지가 parent `WorkRun`을 만든다.
2. Main Agent session이 대화 context, Project context, workspace, 정책을 읽는다.
3. 구조화 decision을 deterministic validator가 검증한다.
4. `delegate`이면 Task DAG를 저장하고 적합한 Agent definition/version을 선택한다.
5. 각 Task는 독립 `Attempt`, `Dispatch`, `AgentSession`, `ExecutionSnapshot`을 가진다.
6. Scheduler가 dependency, concurrency, budget, approval gate를 지킨다.
7. 각 하위 Agent는 결과와 evidence/artifact reference를 제출한다.
8. verifier가 요구된 acceptance와 evidence를 확인한다.
9. Main/synthesizer가 성공·실패·미측정 usage를 숨기지 않고 최종 응답을 작성한다.
10. 사용자 수정 지시는 이전 결과를 덮어쓰지 않고 `parentRunId`/`revisionOfRunId`를 가진 새 Run을 만든다.

## 4. 목표 구조

```mermaid
flowchart LR
    UI["Ari Web UI"] --> GW["Next.js Web Gateway"]
    GW --> HOST["Ari Agent Host"]
    HOST --> DB["SQLite WAL / Event + State"]
    HOST --> SECRETS["Windows Secret Store"]
    HOST --> PC["Provider Controller"]
    PC --> API["HTTP Model Providers"]
    PC --> CLI["Codex / Gemini / Claude / Antigravity Runtimes"]
    HOST --> ORCH["Deterministic Orchestrator"]
    ORCH --> MAIN["Main Agent Session"]
    ORCH --> SUB["Specialist Agent Sessions"]
    SUB --> WS["Workspace / Git / Artifacts"]
    HOST --> EVENTS["Durable Run Event Stream"]
    EVENTS --> GW
```

Web Gateway는 표시와 인증된 loopback RPC 중계만 담당한다. Provider credential, CLI process, filesystem write, scheduler lease는 Agent Host가 소유한다.

## 5. 단계별 구현 순서

### AC-02A — Agent Host와 durable store

목표: Provider와 Agent 실행 수명을 Next.js request에서 분리한다.

- 별도 Agent Host process와 authenticated loopback RPC
- SQLite WAL, schema migration, backup, integrity/rollback
- state transition + outbox 원자성, idempotency, sole-writer lease
- JSON v3 -> SQLite dry-run/checksum migration
- Web Gateway 재시작과 active Run 복구

Gate: 기존 AC02-01~AC02-05 전부 통과.

### AC-02B — Secret store와 Provider Controller

목표: Settings에서 만든 외부 API 연결이 실제 adapter가 되게 한다.

- Windows secret store abstraction과 set/replace/delete-only API
- Provider type template과 필드 schema
- Origin/TLS/redirect/timeout/egress 검증
- Registry revision 기반 AdapterFactory와 hot activation/drain
- 연결 test, model discovery, configured model 검증
- OpenAI-compatible, OpenAI API, Gemini API, Anthropic API conformance adapter

Gate: 저장 후 재시작 없이 실제 canary Chat이 선택한 Provider revision으로 성공하고 credential 원문 노출이 0건.

### AC-02C — Provider/Model Settings wizard

목표: 사용자 흐름 1~5와 8~10을 완성한다.

- `종류 선택 -> 연결 정보 -> 인증 -> 연결 시험 -> 모델 선택 -> 저장` wizard
- type별 필수 필드, 안전한 도움말, 단계별 probe 결과
- model 자동 발견/수동 등록/enable/disable/reasoning capability
- 설정 저장 전 최종 요약과 실패 시 수정 위치 안내
- Settings를 닫으면 composer catalog 즉시 refresh
- ready가 아닌 연결은 선택 불가와 정확한 이유 표시

Gate: 각 API type의 성공/401/403/404/timeout/TLS/redirect/empty catalog E2E 통과.

### AC-02D — 대화 계약과 직접 Chat dispatch

목표: Chat/Work 고정과 정확한 Main 모델 호출을 먼저 완성한다.

- `Thread.mode` 불변 schema/API migration
- 새 대화 mode dialog와 locked badge
- thread 기본 model preference와 메시지별 변경 적용
- Registry 기반 Provider/runtime/model selection과 exact snapshot
- Chat direct-only enforcement
- 잘못된/비활성 model, unsupported reasoning의 dispatch 전 거부

Gate: 기존 대화에서 mode 변경 API가 거부되고, 새 Chat의 10개 연속 메시지가 선택한 Provider/model snapshot과 실제 adapter 호출 기록에 일치.

### AC-03 — CLI runtime과 지속 session

목표: Codex, Gemini CLI, Claude Code, Antigravity를 등록뿐 아니라 실제로 실행한다.

- Codex -> Gemini CLI -> Claude Code -> Antigravity -> custom CLI 순서
- 설치/버전/login/model capability 독립 probe
- server-approved executable/argv template, 환경 allowlist
- PTY 또는 JSON/JSONL protocol adapter, cancel/timeout/process-tree 정리
- CLI별 model catalog가 없으면 관리자가 model ID를 등록하고 canary로 검증
- transcript sequence/checkpoint/redaction/reconnect

Gate: 각 활성 CLI가 자신의 모델로 실제 응답하며, refresh 후 같은 session provenance와 terminal history를 복원하고 orphan/secret leak이 0건.

### AC-04 — Workspace write, Git와 artifact evidence

목표: 코드·테스트·배포 Agent가 격리된 결과물을 만들 수 있게 한다.

- 승인 기반 write/upload/delete와 recovery/audit
- attempt별 worktree/lease/provenance
- diff/test/report artifact 계약
- GitLab-first Forge read/write와 강제 approval policy

Gate: 독립 attempt의 파일/branch가 섞이지 않고 승인 전 remote side effect가 0건.

### AC-05A — Agent role와 routing policy

목표: 사용자 흐름 6~8과 20을 완성한다.

- 확장형 role type과 built-in Agent template
- manual/auto model selection의 명시적 schema
- Agent별 instructions, tools, permission, workspace, budget, concurrency
- Project별 Main Agent 선택과 global fallback
- Agent test run과 새 version/rollback
- deterministic routing decision과 거부 이유 audit

Gate: 같은 입력·health snapshot에서 같은 model을 선택하고, hard constraint 위반 fallback이 0건.

### AC-05B — Multi-Agent Work orchestration

목표: 사용자 흐름 11~16을 완성한다.

- Main decision schema와 direct/delegate/clarify/approval 분기
- Task DAG validation, cycle/cross-Run/grant 차단
- Attempt/Dispatch lease, retry, fallback, replan, cancel
- verifier/synthesizer evidence contract
- revision WorkRun과 이전 결과 연결
- 실패/취소/측정 불가를 포함한 최종 합성

Gate: 두 specialist와 verifier를 포함한 Work를 세 번 연속 성공시키고, Gateway/Host 재시작 시험에서 중복 dispatch와 누락 이력이 0건.

### AC-06 — 진행상태·이력 중심 Web Agent IDE

목표: 사용자 흐름 14, 19, 20을 명확한 UI로 제공한다.

- 오른쪽 panel에 Run -> Task -> Attempt -> Agent session 계층
- Agent 이름/역할, Provider/runtime/model, reasoning, status, elapsed, usage source
- waiting/approval/retry/fallback/cancel/failure를 색상 외 text/icon으로 표시
- 이전 대화 선택 시 해당 대화의 timeline/terminal/artifact tab 복원
- refresh 중 running 상태와 elapsed time 복원
- Agent 상세에서 입력 요약, output/evidence, 선택 이유, event trace 조회
- 360/768/desktop과 keyboard/focus/a11y E2E

Gate: Project/Conversation 전환 100회에도 다른 대화의 Agent/terminal/history가 섞이지 않고 모든 실행 provenance를 UI에서 추적 가능.

## 6. 데이터 계약 변경

다음 schema는 version migration과 round-trip/restart test를 동반한다.

- `ProviderConnection v2`: lifecycle state, provider template, secret revision metadata, probe/model sync revision
- `RuntimeProfile v2`: executable reference, auth state, protocol/capability probe revision
- `AgentDefinition v2`: extensible role type, `selectionMode`, routing constraints, project/global scope
- `Thread vNext`: immutable mode, default Main Agent/model preference
- `WorkRun vNext`: parent/revision relation, decision type, main session ID
- `Task/Attempt/Dispatch`: durable state, dependency, lease/epoch, idempotency key
- `AgentSession v2`: exact definition/runtime/model/provider revision과 lifecycle
- `UsageAttempt`: Agent/session/attempt별 source와 unavailable reason
- `RunEvent`: 대화 이력 복원에 필요한 구조화 event와 sequence

기존 JSON v3는 AC-02 migration 검증이 끝날 때까지 보존한다. rollback은 Host를 중지하고 SQLite backup과 JSON checksum을 확인한 뒤 이전 Web Gateway로 되돌릴 수 있어야 한다.

## 7. API/RPC 계획

대표 Web API는 다음과 같다. 실제 credential과 절대 executable path는 safe DTO에서 제외한다.

```text
POST   /api/provider-connections/wizard/validate
POST   /api/provider-connections
PATCH  /api/provider-connections/:id
PUT    /api/provider-connections/:id/credential
DELETE /api/provider-connections/:id/credential
POST   /api/provider-connections/:id/probe
POST   /api/provider-connections/:id/models/sync

POST   /api/runtime-profiles/:id/probe
POST   /api/runtime-profiles/:id/test-run

POST   /api/agent-definitions
POST   /api/agent-definitions/:familyId/versions
POST   /api/agent-definitions/:id/test-run
POST   /api/agent-definitions/:familyId/rollback

POST   /api/projects/:projectId/threads
POST   /api/threads/:threadId/messages
GET    /api/threads/:threadId/runs
GET    /api/runs/:runId/timeline
GET    /api/runs/:runId/agent-sessions
POST   /api/runs/:runId/cancel
POST   /api/decision-gates/:gateId/resolve
```

`PATCH /api/threads/:threadId`는 title, archive, pin 등의 안전한 metadata만 허용하고 `mode`는 schema에서 거부한다.

## 8. UI 계획

### Settings / 모델 제공자

- 첫 화면은 `연결됨`, `조치 필요`, `사용 불가`, `비활성` 그룹
- `새 제공자` wizard는 API/CLI/고급 type을 먼저 선택
- credential은 입력 후 다시 표시하지 않고 `설정됨 · 교체 · 제거`만 제공
- CLI는 `서버에서 탐지`, version, login state, model source를 표시
- 저장과 연결 성공을 분리해 잘못된 성공 표시를 금지

### Settings / Agents

- 역할 template 선택 후 이름·instructions·권한·workspace·budget 설정
- 모델은 `자동 선택`이 기본이며, 수동 선택 시 Provider -> Model -> reasoning 3단 구조
- 자동 선택에는 hard constraint와 우선순위를 사람이 읽을 수 있게 표시
- Main Agent는 Project 기본값과 global fallback을 구분

### Conversation

- 새 대화 dialog에서 Chat/Work와 초기 Main model을 선택
- 생성 후 mode는 badge/tooltip으로 잠김
- composer의 모델 변경은 `다음 메시지부터`임을 표시
- assistant message header에 실제 Provider/model/reasoning을 표시

### Work 상태 panel

- 상단: Run 상태, elapsed, Main Agent, 예산/usage
- 본문: Task DAG와 Agent card
- Agent card: 역할, Provider/runtime/model, 상태, 시작/종료, retry/fallback, usage source
- 하단/탭: timeline, terminal, artifact, approval, verifier evidence

## 9. 사용자 시나리오 추적표

| 요청 단계 | 구현 단계 |
|---|---|
| 1~5 Provider 추가/수정/연결 | AC-02B, AC-02C, AC-03 |
| 6~8 Agent 등록/모델 자동 선택/저장 | AC-05A |
| 9~10 선택 모델로 Chat | AC-02D |
| 11~13 Work와 하위 Agent dispatch | AC-05B |
| 14 진행상태 panel | AC-06 |
| 15 최종 합성 | AC-05B |
| 16 수정 지시 | AC-05B revision Run |
| 17~18 Chat/Work 불변과 새 대화 | AC-02D |
| 19 대화별 Agent 이력 | AC-02A, AC-05B, AC-06 |
| 20 Agent별 Provider/model provenance | AC-01 snapshot, AC-05B, AC-06 |

## 10. 검증 전략

- unit/contract: schema, migration, redaction, routing, DAG, state machine
- adapter conformance: 성공, auth 실패, timeout, redirect, malformed body, empty model catalog, cancellation, usage
- failure injection: save/probe/dispatch/complete/outbox 사이 Host kill
- security: secret canary를 source/browser/log/argv/transcript/SQLite export에서 검색
- E2E: Provider wizard -> model 선택 -> Chat, Agent wizard -> Work -> 하위 Agent -> 합성 -> 수정 지시 -> history restore
- recovery: 두 번째 E2E에서 Web Gateway, 세 번째 E2E에서 Agent Host 재시작
- accessibility/responsive: 360px, 768px, desktop, keyboard, focus trap/restore, screen reader label
- usage: `provider_reported | cli_reported | estimated | unavailable` 외 값을 허용하지 않음

## 11. 구현 시작 전 외부 선행조건

다음은 코드가 자동으로 완료했다고 가정하지 않는다.

- 실제 사용할 외부 API의 회전된 credential과 billing/quota 확인
- Codex/Gemini CLI/Claude Code/Antigravity의 설치와 사용자 로그인
- Agent Host native dependency와 Windows startup 등록 승인
- Windows secret store 구현 방식 ADR 승인
- AC-02 migration용 현재 JSON backup과 rollback rehearsal

## 12. 완료 판정

20개 요청을 모두 완료했다고 말하려면 다음이 모두 참이어야 한다.

- Settings에서 만든 ready Provider가 재시작 없이 실제 호출됨
- 활성화된 각 CLI runtime이 실제 모델로 canary를 통과함
- Chat/Work mode가 서버와 UI 모두에서 불변임
- Work가 직접 응답 또는 하위 Agent dispatch를 schema대로 결정함
- 모든 하위 Agent 실행이 대화에 영속되고 refresh/restart 후 복원됨
- Agent마다 실제 Provider/runtime/model/reasoning/usage source가 표시됨
- 수정 지시가 이전 실행을 보존한 revision Run으로 완료됨
- secret leak, 중복 dispatch, stale completion, Run 간 이력 혼입이 0건임
- 전체 acceptance matrix와 최종 보안·접근성 gate가 통과함

