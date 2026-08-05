# Ari Agent Cloud 구현 순서

## 실행 규칙

1. `docs/implementation/terra-phase-1/acceptance-matrix.md`가 전부 충족되기 전에는 AC production code를 시작하지 않는다.
2. Phase 1 완료 commit/tag에서 별도 Agent Cloud branch를 만든다.
3. 각 단계는 [수용 기준](./acceptance-matrix.md)을 자동 또는 재현 가능한 수동 시험으로 통과해야 다음 단계로 넘어간다.
4. 외부 CLI 설치, native module, 서비스 등록, firewall/network 변경, Git 원격 쓰기는 별도의 사용자 승인 후 수행한다.
5. Orca는 AC-00 PoC 대상이며 필수 dependency가 아니다.
6. 기존 JSON store는 migration 검증이 끝날 때까지 삭제하지 않는다.

## 의존 관계

```mermaid
flowchart LR
    G0["G0 Phase 1 종료"] --> A0["AC-00 기준선 / PoC"]
    A0 --> A1["AC-01 계약 / Registry"]
    A1 --> A2["AC-02 Durable Agent Host"]
    A2 --> A3["AC-03 PTY / CLI Runtime"]
    A2 --> A4["AC-04 Workspace / Git / Forge"]
    A3 --> A5["AC-05 Multi-Agent Orchestration"]
    A4 --> A5
    A5 --> A6["AC-06 Web Agent IDE"]
    A6 --> A7["AC-07 Remote / Mobile / Security"]
    A6 --> A8["AC-08 Custom Agent Platform"]
```

## G0 — Terra Phase 1 종료

목표: 현재 구현을 안정된 기준선으로 닫고 미래 아키텍처 변경과 섞이지 않게 한다.

작업:

- Phase 1 acceptance matrix 전체 재검증
- 현재 dirty 변경의 소유와 의도 확인
- secret scan과 테스트 결과 기록
- baseline commit/tag 생성
- JSON 데이터 backup 및 복구 시험
- Agent Cloud 작업 branch 생성

완료 조건: Phase 1의 미충족 항목이 0개이고 회귀 테스트 기준선이 보존된다.

## AC-00 — Discovery, ADR, compatibility PoC

목표: 설치와 아키텍처 위험을 production code 전에 제거한다.

작업:

- 현재 PC의 CPU/RAM/GPU/storage, Node, Git, shell 환경 inventory
- Node 24 LTS 전환과 Next.js/native dependency compatibility 확인
- `git`, Codex, Gemini CLI, Antigravity runtime, `glab`, `gh`, 선택적 Orca의 존재/버전/auth를 side-effect 없이 probe
- Local LLM의 model list, JSON, streaming, tool schema, cancellation, usage canary
- Orca exact version pin 후 `serve`/JSON CLI의 start, prompt, cancel, attach, resume, crash semantics PoC
- Windows Unicode/space/long path와 process tree 종료 시험
- ADR: native Agent Host, adapter boundary, SQLite ownership, transport, secret store
- 위협 모델과 데이터 분류 작성

현재 조사 시점의 server PATH에서는 Git과 Codex만 확인됐고 `glab`, `gh`, Gemini CLI, Antigravity CLI, Orca는 확인되지 않았다. 이는 설치 여부를 단정하는 결과가 아니며 AC-00에서 사용자 환경과 실행 경로를 다시 probe한다.

산출물:

- runtime/CLI compatibility matrix
- version pin과 capability probe fixture
- threat model/ADR
- benchmark 및 PoC 결과

완료 조건: 어떤 adapter도 없는 상태에서 Ari Chat이 계속 동작하고, 실패한 probe가 UI/API를 중단시키지 않는다.

## AC-01 — Domain contract와 동적 Registry

목표: 현재 provider 중심 객체를 Provider/Model/Runtime/Agent/Session으로 분해한다. 이 단계는 동작을 크게 바꾸지 않는 strangler layer다.

작업:

- versioned schema와 Zod validator 작성
- `ProviderConnection`, `ModelProfile`, `RuntimeProfile`, `AgentDefinition`, `ExecutionSnapshot`
- `Workspace`, `RepositoryBinding`, `ForgeConnection`
- `Run`, `Task`, `Attempt`, `Dispatch`, `DecisionGate`, `Approval`, `Artifact`, `UsageAttempt`
- capability taxonomy와 risk level
- `RuntimeAdapter`, `ModelAdapter`, `WorkspaceBackend`, `ForgeProvider` interface
- 기존 Local/OpenAI/Gemini/Codex provider를 compatibility adapter로 감싸기
- dynamic probe와 model/runtime availability endpoint
- Agent definition versioning, enable/disable, default/fallback policy
- adapter conformance test kit

완료 조건:

- 현재 Chat/provider 테스트가 유지됨
- runtime 또는 model이 없어도 registry 응답은 부분 성공
- Run마다 resolved execution snapshot이 저장됨
- unsupported reasoning/model 조합은 dispatch 전에 거부됨

세부 실행 계약은 `registry-workspace-spec.md`를 따른다. 사용자가 우선 요청한 서버 workspace를 조기에 검증하기 위해 AC-01을 다음 네 묶음으로 나눈다.

- **AC-01A Registry contract**: Provider/Model/Runtime/Agent schema, migration, redaction
- **AC-01B Settings CRUD**: provider/model/runtime/Agent 편집과 partial-health probe
- **AC-01C Workspace bootstrap**: Project binding과 read-only tree/content/preview API
- **AC-01D File browser**: 오른쪽 preview tab, search, responsive/accessibility E2E

AC-01C의 서버 내부 구현은 `WorkspaceBackend` 뒤의 임시 bootstrap adapter다. AC-02에서 Agent Host RPC로 이동하며 React/browser가 filesystem에 직접 접근하지 않는다. rename/write/delete/upload는 승인·audit·recovery가 준비되는 후속 단계까지 disabled다.

## AC-02 — Durable Agent Host

목표: 실행 수명을 Next.js request와 분리하고 crash/restart 후 정확히 복구한다.

작업:

- Node 24 LTS 기반 별도 Agent Host package/process
- authenticated loopback RPC와 health/version negotiation
- SQLite WAL schema, migration, backup, integrity check
- Agent Host 단일 writer와 transaction boundary
- durable queue, scheduler lease/epoch, retry, timeout
- state transition + outbox atomic transaction
- idempotency key와 payload hash
- JSON store -> SQLite dry-run migration, checksum, rollback
- startup reconciliation과 interrupted state 분류
- structured event subscription
- Windows Credential Manager/DPAPI-backed secret store와 set/replace/delete-only API
- Registry revision을 실제 adapter로 만드는 Provider Controller와 hot activation/drain
- OpenAI-compatible/OpenAI/Gemini/Anthropic API adapter conformance와 model discovery
- `Thread.mode` 생성 후 불변 계약과 Registry 기반 직접 Chat dispatch
- Windows startup 등록은 opt-in 설치 단계로 분리

완료 조건:

- 계획/dispatch/외부 action의 임의 지점에서 process를 종료해도 상태가 중복 없이 복구됨
- 두 Host가 동시에 같은 Run을 소유하지 못함
- JSON migration dry-run과 rollback이 데이터 손실 없이 성공
- Web Gateway만 재시작해도 Agent Host Run이 유지됨
- Settings에서 저장한 ready API Provider가 서버 재시작 없이 실제 Chat에 사용됨
- 기존 대화의 Chat/Work mode 변경은 API와 UI 모두 거부됨

## AC-03 — PTY supervisor와 CLI Agent runtime

목표: Codex, Gemini CLI, Antigravity/custom Agent를 독립 terminal에서 지속 실행하고 Web에서 재연결한다.

**AC-03B Host-owned Shell Terminal은 2026-07-25 완료했다.** AC-03A의
비대화형 Codex JSONL Runtime을 보존하면서 protocol v3/schema v6, private
workspace staging, durable TerminalSession/controller journal, framed output,
Host RPC/Gateway와 xterm attach surface를 정식 승격했다. 설치형
`ARI2TERM0`/`ARTM` Broker에서 ConPTY/Job, 2세션 병렬, 동일 PID warm attach,
secret redaction, restart respawn 0, terminate와 Host crash orphan 0을 실제
검증했다. 상세 evidence는 `ac03b-shell-terminal-execution-spec.md`를 따른다.

순서:

1. shell terminal
2. Codex adapter
3. Gemini CLI adapter
4. Claude Code adapter
5. Antigravity 공식 SDK/runtime adapter
6. custom process adapter
7. 선택적 Orca adapter

작업:

- `node-pty`/ConPTY supervisor와 process tree lifecycle
- control stream과 output stream의 논리 분리
- output sequence/generation, bounded buffer, pause/resume, snapshot
- framed append log, atomic checkpoint, torn-tail/gap detection
- create/attach/detach/resize/input/signal/terminate
- JSONL/exit/usage parser와 structured worker protocol translator
- CLI별 capability/version/readiness/resume probe
- 중앙 permission policy를 CLI option으로 최소 변환하되 Tool Gateway에서 재검사
- terminal secret redaction과 transcript retention
- xterm.js 기본 surface와 reconnect client

완료 조건:

- 서로 다른 workspace에서 terminal 두 개와 Agent 두 개를 병렬 실행
- browser 새로고침 후 동일 process에 warm reattach
- Agent Host 재시작 후 history-only와 resumable 상태를 정확히 구분
- slow client에도 다른 terminal과 scheduler가 멈추지 않음
- cancel이 자식 process tree까지 종료하고 orphan이 남지 않음

## AC-04 — Workspace, Git worktree, GitLab-first Forge

목표: coding Agent 결과를 격리된 실제 변경, 검증, review로 연결한다.

### AC-04A Local workspace/Git

- repository register/clone와 canonical base fetch
- base SHA pin과 stale-base policy
- attempt별 worktree/lease/provenance
- branch, diff, status, test artifact
- trusted Git broker의 commit
- dirty preservation과 ownership-aware GC
- symlink/junction/UNC/path boundary 방어

### AC-04B GitLab read

- provider-neutral Forge contract
- GitLab.com/self-managed host probe
- `glab` bootstrap 또는 OAuth Code + PKCE
- repository, branch, issue, MR, reviewer/approval, pipeline/job 조회
- token health/expiry/revoke 진단

### AC-04C 승인된 write와 event

- branch push, draft MR, comment, pipeline trigger/retry
- protected branch/merge/deploy risk policy
- webhook verification, replay guard, idempotent queue
- webhook 유실 대비 polling reconciliation
- Agent process와 remote credential 분리

### AC-04D GitHub parity

- GitHub App 연결
- PR, Issue, Checks/Actions mapping
- 동일 Forge conformance suite 통과

완료 조건: 세 개 attempt가 동일 repository에서 병렬 변경되어도 파일과 branch가 섞이지 않고, 사용자 승인 전 원격 side effect가 0건이다.

## AC-05 — Multi-Agent scheduler와 orchestration

목표: Ari의 plan/verifier/synthesizer를 durable Agent fleet에 연결한다.

작업:

- LLM plan proposal -> deterministic DAG validation
- dependency edge, cycle detection, plan revision/approval
- capability/privacy/model/quota/cost/latency/reliability routing
- provider/runtime별 concurrency와 circuit breaker
- Task/Attempt/Dispatch lifecycle와 completion authority
- heartbeat, lease reclaim, cancel, retry, fallback, replan
- 확장형 Agent role template과 manual/auto model selection 정책
- Project별 Main Agent 선택과 global fallback
- Main decision의 direct/delegate/clarify/approval 구조화 계약
- Agent message, question, escalation, decision gate
- approval/budget reservation 및 settlement
- verifier와 synthesizer evidence contract
- multi-attempt compare/winner recommendation
- manual Agent/model override와 run pause/resume

첫 기준 Run:

- 등록된 Research Agent provider(All4land 또는 실제 local-only provider)
- Codex coding Agent
- verifier
- 별도 terminal/worktree
- 사용자 approval gate
- GitLab draft MR

완료 조건: 오래된 dispatch 완료가 거부되고, Agent 실패를 다른 runtime으로 재배정하며, 재시작 후 같은 외부 action을 중복 실행하지 않는다.

## AC-06 — Web Agent IDE

목표: Orca의 생산성은 가져오되 Ari의 Chat/Work 중심 UX로 통합한다.

작업:

- 전역 Home/Chat, Work, Agents, Inbox, Repositories, Usage, Settings
- Project의 Conversation, Run, Workspace, Artifact, Review
- universal surface와 recursive pane tree
- terminal/editor/diff/timeline/review/artifact tabs
- split, tab move, merge, maximize, focus cycle, preset
- workspace layout/focus/session restore
- Task DAG와 structured Timeline
- Agent fleet 상태/heartbeat/model/cost
- 대화별 Run/Task/Attempt/Agent session 이력과 실제 Provider/runtime/model/reasoning provenance
- 새 대화 생성 시 Chat/Work 선택, 생성 후 immutable mode badge
- Provider 연결 wizard와 Agent 역할/model routing editor
- Approval Inbox quick action
- GitLab MR/pipeline과 GitHub PR/check 중립 Review UI
- compare attempts, verifier evidence, diff annotation
- 16px 이상 기본 본문, terminal zoom, keyboard/accessibility
- 360/768/desktop responsive behavior

Browser Lab은 terminal/Run/Review 핵심이 안정된 뒤 AC-06 후반에 추가한다. arbitrary site iframe 대신 Agent Host가 소유한 managed browser runtime을 사용한다.

완료 조건: mouse 없이 terminal 두 개를 분할/이동/닫고, Inbox에서 승인 후 해당 Run/diff로 이동하며, refresh 뒤 layout과 실제 process 상태가 복구된다.

### AC-06 Beta 현재 판정

2026-07-29 기준 AC06-01~09는 pane Workbench, Inbox/Review, Task DAG,
Agent/Provider/runtime/model/reasoning/usage provenance, Agent revision rollback과
360/768/desktop E2E를 통과했다. 실제 Host-owned Terminal 두 process,
warm attach, restart 보존과 secret redaction canary도 통과해 **Beta 완료**로
판정한다. managed Browser Lab은 Beta 후속 확장이다. 상세 결과는
[AC-06 Web Agent IDE Beta 완료 보고서](./ac06-web-agent-ide-beta-report.md)를
따른다.

## AC-07 — Remote PWA와 운영 보안

목표: PC의 Agent Host를 개인 Agent Cloud처럼 안전하게 원격 관리한다.

작업:

- private network 우선 배포
- device pairing, WebAuthn/passkey, short-lived session
- token rotation/revocation와 device inventory
- TLS, origin/CSRF, WebSocket auth, rate limit
- method/capability allowlist와 원격 권한 축소
- 모바일 Inbox, running Agents, Run summary, approval, diff
- push notification은 민감 내용을 포함하지 않음
- audit export, backup/restore, incident revoke
- optional sandbox/container runtime와 network egress allowlist

완료 조건: 미인증 device의 정보 노출과 action 실행이 0건이고, device revoke가 기존 WebSocket과 token을 즉시 무효화한다.

### AC-07A/AC-07B 현재 판정

2026-07-29 기준 AC-07A 순수 계약에 이어 AC-07B의 Agent Host schema v9,
v8→v9 offline migration/rollback, redacted inventory RPC, version-fenced
idempotent revoke, same-origin loopback 관리 API와 Settings 장치/세션 UI를
구현했다. pairing one-shot, hash-only bearer 저장, session rotation,
capability escalation 차단, device revoke와 active session 전체의 atomic
invalidation을 격리 SQLite에서 검증했다. 관리 UI는 desktop/tablet/mobile
접근성과 overflow 검증을 통과했다.

이 묶음은 원격 접속 활성화가 아니다. 다음 AC-07C는 WebAuthn pairing과
assertion, dedicated authenticated `/api/remote` projection, TLS/private
overlay, CSRF/rate-limit, WebSocket epoch disconnect를 순서대로 구현한다.
이 gate 전까지 `remoteBindEnabled=false`와 loopback-only를 유지한다.

### AC-07C1 현재 판정

2026-08-01 기준 loopback WebAuthn ES256 등록/assertion, 실패 시에도 소비되는
one-shot challenge, Host-owned short-lived session, HttpOnly bearer, CSRF,
rotation과 process-local rate limit을 구현했다. Settings는 Passkey 등록·로그인·
rotation 및 session 재검증을 제공하고 3개 viewport의 browser ceremony E2E를
통과했다. 이 단계는 remote projection/TLS/private overlay/WebSocket/PWA를
포함하지 않으므로 AC07-01~04와 remote bind는 아직 미완료다.

### AC-07C2 현재 판정

2026-08-01 기준 hash-only bearer/CSRF proof를 받는
`remote.operation.authorize` Host RPC와 operation별 capability/R0·R1 정책,
session idle sliding 및 허용·거부 감사를 연결했다. 인증된 loopback 전용
`/api/remote`는 Inbox, Run 목록·상세, artifact metadata와 exact confirmation이
필요한 R1 plan 승인·거절만 제공한다. projection은 provider/model/runtime
snapshot, task metadata, event data와 artifact content를 반환하지 않는다.

질문 응답, 실제 Git diff, WebSocket epoch disconnect, private TLS/overlay와 mobile
PWA는 다음 묶음이다. 이 항목들이 없으므로 AC07-01~04와 remote bind를 완료로
표시하지 않는다.

### AC-07C3a 현재 판정

2026-08-01 기준 `git.worktree.diff` Host RPC와 인증된
`/api/remote/runs/{runId}/diff`를 연결했다. diff는 Agent Host의 attested Git
실행기가 exact base→head commit을 직접 계산하며 Run/Task/Attempt, worktree state
version, repository/workspace revision과 canonical source stage가 모두 일치해야 한다.
browser projection은 patch/file content 없이 상대경로, additions/deletions,
binary 여부와 전체 SHA-256만 최대 500개 제공한다.

Main Agent clarification 생성과 답변의 one-shot 실제 소비 계약은 아직 제품 실행
흐름에 없으므로 `question.respond` route를 성공한 척 추가하지 않았다. WebSocket
epoch disconnect, private TLS/overlay와 mobile PWA도 계속 다음 묶음이다.

## AC-08 — Custom Agent Platform

목표: 사용자가 향후 맞춤형 Agent를 안전하게 추가하고 평가·배포·rollback한다.

작업:

- Agent Studio와 manifest editor
- instructions/schema/skill/tool bundle
- capability와 secret requirement review
- evaluation dataset, canary, benchmark
- version publish/default promotion/rollback
- MCP/tool registry와 signed package/source metadata
- Agent별 budget, concurrency, runtime/model policy
- Project template와 Agent team template

완료 조건: 새 Agent version의 Run snapshot이 재현 가능하고, rollback이 기존 Run을 변경하지 않으며, 허용하지 않은 capability를 요청하면 실행 전에 차단된다.

### AC-08A~G 최종 판정

2026-08-02 기준 manifest/policy review, content-addressed immutable staging,
Host-owned catalog와 AgentDefinition revision publish, 평가 통과 default 승격/rollback,
exact package dispatch와 RunTask snapshot을 구현했다. Agent Studio는 Registry에서
검증된 model/runtime만 선택하며 reasoning/approval/budget/concurrency/timeout/retry를
package revision에 결합한다.

Ed25519 Publisher 공개 키와 Tool/MCP server reference는 Host registry가 versioned
state로 소유한다. Project/Agent team template은 적용 전에 모든 package default의
평가 상태를 검사하고, 생성된 project에 exact digest를 고정한다. global default 변경
후에도 기존 project와 기존 Run은 변하지 않는다. AC08-01~03은 최종 통과로 판정한다.
세부 evidence는 [AC-08 최종 구현 보고서](./ac08-final-report.md)를 따른다.

## AC-09 — Managed Tools & Browser Runtime

목표: AC-08에서 승인된 Tool/MCP capability를 Host-owned credential, probe,
supervised invocation과 managed Browser에 연결한다.

작업:

- exact capability revision에 결합된 managed tool runtime profile
- set-only credential slot과 bounded partial-health probe
- MCP stdio/HTTPS supervisor, invocation lease, approval와 output redaction
- Host-owned Browser session, origin policy와 artifact capture
- Settings/Workbench 관측 UI와 orchestrator tool loop
- cancel/restart/crash/idempotency/secret/accessibility 검증

완료 조건: 등록되지 않은 process/origin/credential/workspace 권한은 실행 전에
차단되고, 실제 invocation이 exact Run/Task/Attempt와 runtime revision에 귀속되며,
재시작·취소·crash 뒤 중복 실행과 orphan이 없다.

### AC-09A~G 완료 판정

2026-08-02 기준 Host-owned runtime/credential/invocation/Browser aggregate와 RPC,
set-only DPAPI credential, MCP HTTPS probe/invocation, exact approval, cancel/restart
stale-settlement 차단, content-addressed Browser artifact 계약, Agent Studio 및
Tools & Browser Workbench를 구현했다. desktop/tablet/360px 접근성과 overflow
검증도 통과했다.

Browser Host 강제 종료는 실제 Chromium descendant 3개/orphan 0을 통과했다.
MCP stdio는 protected catalog/bundle verifier, production pipe transport, native
`ARI2MCP10`/`AMCP` Job Object 경계를 관리자 승인으로 설치한 뒤 실제 probe 1회,
invoke 3회, cancel/Host crash root·descendant orphan 0과 credential output leak 0을
통과했다. AC-09A~G 구현 작업은 한 번 순회했고 production Browser positive canary와
실제 Codex 기반 Work/Chat Tool round-trip을 각각 3회 통과했다. package digest와 exact
HTTPS origin에 묶인 Browser cookie는 DPAPI에서 Host 메모리로만 해제해 실제 Chromium에
HttpOnly·Secure·SameSite=Strict로 주입했고, safe DOM/SQLite/artifact/process argv/DPAPI
ciphertext leak 0 canary를 통과했다. 이에 따라 AC-09 전체를 완료 판정한다.
세부 evidence는 [AC-09 Managed Tools & Browser Runtime 구현 보고서](./ac09-implementation-report.md)와
[실행 규격](./ac09-managed-tools-browser-spec.md)을 따른다.

## AC-10 — Scheduled Assistant

목표: 기존 Agent Host의 SQLite lease·queue·outbox를 사용해 one-off·반복 Work를
timezone과 재시작 경계에서 중복 없이 실행하고 상태·알림·예산을 사용자가 통제한다.

작업 순서:

1. AC-10A versioned Schedule aggregate와 recurrence
2. AC-10B content-addressed request blob
3. AC-10C scheduler lease/epoch 기반 due dispatch와 missed-run
4. AC-10D Project/Agent/policy/budget-bound Work composition
5. AC-10E notification ledger와 quiet hours
6. AC-10F Scheduled UI와 history
7. AC-10G-1 request stage lease/reference-aware GC와 임시/만료 Thread 사전 차단
8. AC-10G-2 durable Project/Thread lifecycle fence와 startup recovery
9. AC-10G-3 schema v10 bounded history query와 exact offline upgrade/rollback
10. AC-10F-S7 archived Schedule의 paused-only 복원과 durable/public provenance
11. 나머지 AC-10G restart/DST/clock/budget/secret/accessibility 운영 canary

### AC-10A~G-3 history query·S7 restore slice 현재 판정

2026-08-05 기준 paused-first `assistant-schedule` aggregate, one-off/daily/weekly
recurrence, IANA timezone, DST gap skip/overlap earlier, activate/pause/archive와 exact
occurrence fence를 구현했다. Schedule state에는 request 원문 대신 content-addressed
blob reference, SHA-256과 byte count만 둔다. AC-10A 당시 schema v9와 generic durable table을
유지하고 private Host RPC와 same-origin Web UI를 연결했다. 집중 테스트는 timezone/DST,
idempotent create, stale occurrence,
one-off completion과 DB 재시작 복구를 통과했다. AC-10B request store는 1 MiB 이하
strict UTF-8만 content hash로 immutable 저장하고 read 때 path/hash/count를 다시
검증한다. traversal·변조·oversized를 거절하고 request canary의 SQLite 누출 0을
확인했다.

AC-10C는 Host heartbeat가 현재 scheduler lease/epoch를 transaction 안에서 다시
검증한 뒤 exact occurrence의 Schedule state/outbox와
`assistant.schedule.dispatch` queue job을 함께 기록한다. 동일 occurrence job ID와
expected version이 재시작/takeover 중복을 차단하며, 5분 grace 이후 `skip`과
`run-once`, 이전 job이 queued/running인 overlap skip을 검증했다. 이 단계만으로는
Work Run을 생성하지 않는다.

AC-10D의 Host composer는 schedule job만 job-type fence로 claim하고, 평가 통과한
exact Agent package digest/definition revision을 다시 검증한다. 예약 시 고정된
Provider/model/runtime revision, permission policy hash, routing policy와 예산을 원문
없는 queue snapshot에 유지한 채 deterministic Run ID로 orchestration Run·Plan을
생성하고 승인한다. crash 전후 command replay는 기존 durable orchestration
idempotency를 재사용한다. 다른 runtime queue는 claim하지 않으며 package drift나
composition 누락은 Run 생성 전에 fail closed한다. 이어서 deterministic
`assistant.schedule.execute` job과 authenticated loopback byte handoff, exact-attempt
claim/renew/ack/defer 및 request buffer zeroize worker까지 구현했다. worker callback을
기존 `WorkOrchestrator`의 precomposed 실행 경로에 결합했고, 모든 frozen
Agent/package/owner/model/runtime/reasoning/permission을 첫 Provider 호출 전에 검증한다.
Web Store의 Message/Run/Task/Event atomic projection, specialist → verifier → Main synthesis
Demo Provider 실행과 terminal replay Provider 재호출 0을 검증했다. lease·종료로 실행
소유권을 잃으면 `interrupted`로 닫고 자동 재실행하지 않으며 사용자 취소는 `cancelled`다.
Node startup hook이 첫 API 요청 전에 worker를 시작한다. exact binding의 일시 readiness
장애는 Host terminal로 오판하지 않고 defer하며, Web terminal Run/assistant/Event를 한
mutation으로 먼저 봉인한 뒤 Host를 정산한다. Host 정산 retry와 Web/Host 상태 mismatch에서
Provider 재호출 0 및 잘못된 ack 0을 검증했다.
terminal commitment는 남은 Task 상태 hash까지 포함하며 ACK-loss replay에서 결과,
assistant, Event와 Task 변조를 모두 거절한다. 사용자 취소 의도는 Host 호출 전에
Store에 기록하고 scheduled terminal/Task를 원자적으로 닫는다.

남은 AC-10D 운영 gate는 Host due dispatch부터 Web claim/renew, immutable package instruction
load, 실제 Provider 실행과 exact ack까지의 결합 canary다. v1은 `internal` Project만 허용한다.
이 gate와 AC-10E~G가 완료되기 전에는 Scheduled control을 활성화하거나 운영 예약 Work가
검증됐다고 표시하지 않는다. 세부 계약은
[AC-10 Scheduled Assistant 실행 규격](./ac10-scheduled-assistant-spec.md)을 따른다.

AC-10E의 Host core는 deterministic execution/Run ID, sealed source dispatch와 완료·실패
terminal Run provenance를 검증한 뒤 content-free notification,
outbox, browser/desktop별 delivery job과 scheduled execution ACK를 하나의 transaction으로
기록한다. 정책·read/archive는 lost-response replay를 지원하며 생성시각/project/state 필터가
bounded limit보다 먼저 적용된다. quiet hours는 자정 교차와 DST gap/overlap을 보수적으로
처리하고 delivery claim 직전에 현재 정책을 다시 검사한다. 채널 비활성화는 pending delivery를
원자적으로 suppress하며 한 채널의 ACK는 다른 채널 상태를 바꾸지 않는다.

AC-10F 첫 Web slice로 Host keyset cursor와 filter-consistent same-origin API, content-safe Inbox,
분리된 Host 알림 Settings와 explicit permission 기반 page-open Web Notification consumer를
구현했다. 기존 live Run Inbox는 Host ledger 장애와 분리해 유지하며 browser consumer의
claim limit/lease/defer는 서버가 고정한다. 표시 성공 뒤에만 ACK하고 표시 후 ACK 유실은
defer하지 않으며 stable tag와 durable lease로 중복 가능성을 줄인다. ACK/defer 응답 유실의
durable exact replay는 아직 보장하지 않는다.

이어지는 Schedule read model slice는 Host `get/list/history` RPC, Project/state 선필터,
archived 기본 제외, `(createdAt, scheduleId)`/version cursor와 content-safe projection을
추가했다. same-origin Web API는 filter/path-bound cursor와 모든 응답 `no-store`를 유지한다.
Agent IDE의 독립 Schedules surface는 desktop/768px/360px에서 목록·상세·안전한 상태 이력,
pagination, keyboard/tab과 compact focus restore를 제공하며 Host 장애를 composer와 격리한다.

AC-10F mutation slice는 private typed Host RPC와 same-origin `POST/PATCH/action`
API를 통해 paused-first 생성, paused 상태 수정, 활성화(재개), 일시정지와
비파괴 보관을 제공한다. 브라우저는 Project/Thread ID와 전문 역할만 제출하고,
서버가 active internal Project·active Work Thread, 평가·publish된 Agent package,
Main 1개·Verifier 1개·전문 Agent 1개 이상의 exact Provider/model/runtime/policy revision을
고정한다. Work 지시는 strict UTF-8 1 MiB write-only binary endpoint로 staging하고,
안전한 Host read model이나 Web 응답에서 원문·blob/hash/reference·구성 내부 ID를
반환하지 않는다. create/update는 operation intent hash와 idempotency key로 exact replay하며,
lost-response·동시 replay race에서 Registry recapture와 원문 재-staging 전에 완료된 전이를
재사용한다. 상태 전이는 expected version으로 fence하고 매 응답 후 authoritative
read model을 다시 읽는다. 수정 시 새 지시를 입력하지 않으면 기존 write-only
지시와 frozen composition을 읽거나 교체하지 않는다.

UI는 상태별 수정/활성화/일시정지/보관 control, 확인 dialog, dirty-discard,
409 초안 보존과 authoritative refetch를 제공한다. focused Host/API/UI 6 files /
73 tests와 Playwright desktop/768px/360px 9 cases는 통과했다. 이 evidence는 실제
Provider 예약 Work 완료나 AC-10 전체 검증이 아니다.

AC-10G-1은 request store를 canonical Agent Host DB path hash별
`databases/<namespace>`로 격리하고 owner marker와 cross-process operation lock을 둔다.
신규 staging은 opaque stage ID와 15분 lease를 만들며, create 또는 지시 교체 update는
같은 request/hash/count의 유효 lease를 durable mutation 성공까지 잡고 성공한 뒤에만
소비한다. 실패한 mutation은 exact retry를 위해 만료 전 lease를 보존한다. Host 시작,
staging 직후와 heartbeat의 15분 주기 sweep은 active lease, 모든 persisted Schedule aggregate,
queued/running `assistant.schedule.dispatch|execute` job이 참조하는 blob을 보호하고 1시간
grace를 지난 미참조 blob·temporary file과 만료 lease만 제거한다. 삭제 전 owner 및 lease/blob GC tree의
unknown entry, symlink/junction, 손상 metadata를 검증하며 하나라도 이상하면 fail closed한다.
pre-namespace legacy root는 DB가 실제 참조하는 blob만 hash·size bound·UTF-8 검증 뒤 복사하고
미참조 legacy blob은 자동 이관하거나 삭제하지 않는다. Registry composition capture는
`temporary=true` 또는 `expiresAt`이 있는 Thread를 거절한다. focused 회귀 7 files / 88 tests와
전체 `npm run check`의 secret scan·typecheck·Agent Host build·전체 lint·Vitest 218 files /
1,505 tests·production build·Host restart recovery가 통과했다.

AC-10G-2 lifecycle slice는 Project/Thread별 versioned Host scope aggregate와
content-free prepare/commit/abort operation journal을 추가했다. Schedule create,
instruction 교체 update와 activate는 현재 Project/Thread generation·eligibility hash를
고정하고, due dispatch는 이를 transaction 안에서 재검증한다. pending·archived·deleted,
legacy 또는 stale scope는 queue job을 만들지 않고 Schedule을 `paused`/`scope-blocked`로
전이한다.

Project 실행 metadata·sensitivity·archive/restore/delete, Thread mode·move·
archive/restore/delete와 workspace rebind Web mutation은 same-origin bounded body,
operation UUID와 original Store timestamp CAS를 요구한다. Host prepare → Store CAS →
Host commit 순서를 유지하며 active/paused Schedule 또는 queued/running Schedule work가
남은 비복원 mutation과 overlapping Project/Thread fence를 `409`로 차단한다. lost response는
같은 intent로만 replay하고, source/target 어느 쪽도 아닌 Store 상태는 pending fence를
유지한다. title/pin처럼 Schedule 적격성에 영향이 없는 metadata는 strict Store CAS만 사용한다.

startup은 paged pending scope를 먼저 exact source=abort 또는 target=commit으로 복구하고,
모호한 state는 자동 해제하지 않는다. 이후 expired temporary Thread를 content-free
deterministic operation으로 같은 fence에 통과시킨다. Host가 없거나 recovery가 실패하면
purge를 건너뛰되 Chat/Provider 초기화는 계속한다. Host scope·due guard, coordinator,
Project/Thread/workspace API, client retry ledger와 startup recovery focused 회귀를 통과했다.

AC-10F-S3는 저장 전 trigger만 private Host RPC로 보내 Host 시각 기준 `evaluatedAt`과
`nextRunAt`을 계산한다. Web/API/Host 어느 경계에도 업무 지시·Project/Thread·Agent/model·경로·
credential을 싣지 않으며, exact response schema, 15초 timeout/abort, stale response 폐기와
Host-clock one-off mutation guard를 구현했다. focused Vitest 5 files / 77 tests, 전체 Vitest
230 files / 1,616 tests 중 229 files·1,613 tests 통과, 1 file·3 tests 의도된 skip과 Schedule
Playwright desktop/768px/360px 9 cases가 통과했다.

AC-10F-S4는 신규 composition v2에 캡처 시점의 bounded Agent·Provider/Runtime·model 표시
이름을 exact authority assignment와 1:1로 동결한다. v1 parse bytes와 정책 hash는 유지하고
v2는 별도 authority hash domain을 사용하되 표시 이름 자체는 실행 권한 hash에서 제외한다.
RPC 응답 계약 변경은 exact health negotiation의 Host version `0.4.4-ac10f-s4`로 구형
Host/Web 조합을 본문 파싱 전에 거절하며 C0/C1 및 Unicode format 문자는 표시 이름에서
fail closed한다.
Host read model은 내부 ID·package·policy·request/path 없이 revision과 표시 이름만 요약하며,
Web 목록/mutation은 compact 상태를 유지하고 상세 GET만 화이트리스트 요약을 제공한다.
기존 v1은 자동 재작성하지 않고 `legacy`, 구성 없음은 `missing`으로 구분한다.
통합 Vitest 13 files / 141 tests와 Schedule Playwright desktop/768px/360px 9 cases가 통과했다.

AC-10F-S5는 일반 편집의 frozen composition retain을 기본으로 두고 paused 편집에서 사용자가
명시적으로 opt-in한 경우에만 현재 등록·평가된 Agent/model revision을 다시 고정한다. refresh는
operation intent와 version CAS에 묶이고 Registry capture 실패 전에 원문 staging을 시작하지 않는다.
브라우저는 성공 뒤 상세를 재조회해 새 frozen summary를 표시하며 `409`에서는 로컬 초안을 보존한다.
focused Vitest 3 files / 45 tests와 Schedule Playwright desktop/768px/360px 9 cases가 통과했다.
S5 당시 트리의 전체 gate는 Vitest 231 files / 1,635 tests 중 230 files·1,632 tests 통과,
1 file·3 tests 의도된 skip과 production build·Host restart recovery까지 통과했다.

AC-10F-S6는 DB schema v9와 기존 outbox event를 그대로 두고 history read model을 v2로
올렸다. Host는 page query + materialized/window set query의 2 reads로 durable event sequence의
최초/재개 활성화 회차, exact source version과 직전 pause/scope-blocked 경계를 도출한다.
aggregate version만 순서 authority로 사용해 clock rollback을 허용하고 모든 과거 activation
segment와 version `1..N` 연속성·유일성을 누적 검증한다. 경계 없는 반복 활성화,
손상 payload·중복 pause·불가능한 archive 구간은 페이지 밖 event까지 fail closed한다.
Web은 safe provenance만 명시적으로 화이트리스트하며 UI는 `처음 활성화`/`일정 재개`, 회차·pause
원인·버전·시각을 entry 자체에서 표시한다. global RPC protocol v5와 Host `0.4.5-ac10f-s6`를
launcher/restart까지 exact 검증해 구형 v4와 stale same-protocol build를 거절한다. 기존 schema9
fixture는 read 전후 DB bytes와 durable rows가 같고 legacy v4 projection도 유지됐다.
통합 Vitest 13 files / 163 tests와 Schedule Playwright desktop/768px/360px 9 cases가 통과했다.
schema v9에는 Schedule identity 선두 index가 없어 두 번째 set query가 unrelated global outbox를
한 번 scan하고 전체 activation segment를 내부 결과로 materialize하는 P2가 남는다. bounded summary와
requested-row query, 별도 schema migration 및 query-plan/row-count canary 후에만 운영 가능하다.
같은 S6 최종 트리의 전체 gate는 Vitest 231 files / 1,661 tests 중 230 files·1,658 tests 통과,
1 file·3 tests 의도된 skip과 production build·exact Host v5/schema v9 restart recovery까지 통과했다.

AC-10G-3는 S6에서 남긴 성능 P2를 별도 schema v10 migration으로 닫았다. `assistant-schedule`
outbox에만 적용되는 `(aggregate_id, aggregate_version, sequence)` partial index를 추가하고,
history provenance는 전체 lifecycle integrity를 SQL에서 누적 검증하되 Node에는 summary 1행과
현재 page가 요청한 activation detail만 반환한다. 600 activation fixture의 `limit=1` head/cursor는
각각 provenance 2행(summary 1 + detail 1)만 반환하면서 600 segment와 version 1,200까지 검증했다.
unrelated outbox 100,000건을 포함한 실제 head/cursor/provenance SQL plan은 모두 v10 index
`SEARCH`를 사용했고 global outbox `SCAN`은 0이었다.

코드 계약은 protocol v5, Host `0.4.6-ac10g3`, DB schema v10이다. 기존 v9 DB는 자동 또는 online으로
바꾸지 않는다. exact offline v9→v10 upgrade와 unchanged v10→byte-exact v9 rollback은 migration
manifest/checksum·source/target fingerprint·byte identity를 확인한다. sidecar/live writer/hard-linked
source/dangling path와 artifact collision을 거절하고 owned no-replace hard-link publication으로
backup·receipt·displaced path race에서 외부 파일을 덮어쓰거나 삭제하지 않는다. orderly injected
failure의 재실행 수렴은 검증했지만 실제 process hard-kill 뒤 stale maintenance lock 또는
hard-link 교체 link-gap 자동 복구는 아직 미검증이다.

AC-10F-S7은 archived Schedule을 `paused`로만 복원한다. 서버는 Schedule에 저장된
Project/Thread로 current runnable scope를 재캡처하고 Host transaction이 open scope를 다시
확인한다. trigger/request/frozen composition/last dispatch metadata는 보존하지만 `nextRunAt`을
계산하거나 dispatch/execution queue를 만들지 않는다. browser body는 `operationId +
expectedVersion`만 허용하며 completed replay를 scope recapture보다 먼저 확인해 lost response와
concurrent completion을 exact result로 수렴시킨다.

Host는 `restored`를 durable event로 기록하고 public history에 안전하게 투영한다. 복원 뒤
활성화는 history schema v3와 activation provenance v2 `archive-restore`로 archive/restore 및
activated-from version을 표시한다. 전체 aggregate version, 모든 archive/restored pair와 interval을
누적 검증해 page 밖 누락·중복·역전·손상도 fail closed한다. 현재 계약은 protocol v6, Host
`0.4.7-ac10f-s7`, DB schema v10이다. AC-10G-3의 protocol v5/Host `0.4.6-ac10g3`은 당시
migration evidence로 보존한다.

focused API/server 6 files / 67 tests, Host/runtime 4 files / 98 tests(실제 임시 DB
AgentHostServer restore client round-trip 포함), UI state 9 tests와 Schedule E2E 9건이 통과했다. 강화 restore
시나리오는 desktop/768px/360px에서 통과했다. 강화 전체 실행 중 복원과 무관한 모바일 Host
장애 격리 시나리오가 한 번 timeout됐으나 동일 빌드 단독 재실행은 통과했다. 이어 현재 트리의
`npm run check`도 secret scan, typecheck, Agent Host build, full lint, Vitest 235 files / 1,712
tests 중 234 files·1,709 tests 통과(1 file·3 tests 의도된 skip), production build와 exact Host
`0.4.7-ac10f-s7`/protocol v6/schema v10 restart recovery까지 통과했다.

approval gate 알림 producer, native desktop toast와 closed-page push는 아직 없다.
cross-process stale lock은 PID 재사용 때 live process로 오인되어 가용성을 막을 수 있다. 실제
process hard-kill 뒤 maintenance lock과 link 교체 중단을 자동 복구하는 절차, DB 이동·동일 경로
교체 시 sidecar namespace 이관/복원 절차도 남는다.
둘 이상의 Web process를 지원하려면 startup recovery와 lifecycle prepare의 process 외부
직렬화도 추가해야 한다.
따라서 AC10-07/08/09는 각각 부분 충족이며, 위 hard-kill 복구 후속과 나머지
AC-10G 및 AC-10D 실제 Provider 운영 결합 canary 전에는 Scheduled 기능 전체를 완료로 표시하지
않는다.

## 첫 구현 묶음

Phase 1이 닫힌 직후에는 다음 순서만 수행한다.

1. AC-00 환경/compatibility report
2. AC-01 순수 TypeScript/Zod 계약과 conformance test
3. 기존 provider를 compatibility adapter로 연결
4. execution snapshot과 usage source 필드 추가
5. 회귀 테스트 통과

이 묶음에서는 PTY, SQLite migration, worktree, GitLab write를 동시에 넣지 않는다. 계약과 현재 동작의 호환성이 고정된 뒤 AC-02로 넘어간다.

## 설치 및 외부 상태 변경 목록

다음은 계획에 포함되지만 자동으로 수행하지 않는다.

- Node 24 LTS 전환
- `node-pty` 등 native dependency 설치
- Gemini CLI, `glab`, `gh`, Orca 또는 Antigravity runtime 설치/로그인
- Windows background service/startup 등록
- GitLab/GitHub OAuth/App 생성
- repository clone/push/MR/PR
- firewall, TLS, Tailscale/WireGuard 설정
- self-managed GitLab Linux VM 구축

각 작업은 해당 단계에서 필요성과 영향, rollback을 제시하고 승인받는다.
