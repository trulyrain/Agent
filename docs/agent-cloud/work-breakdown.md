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
11. AC-10G-4 schema v11 notification list index와 delivery ACK/defer durable replay
12. AC-10G-5 Work 승인 알림 producer와 stale maintenance lock 강제 종료 복구
13. 나머지 AC-10G restart/DST/clock/budget/secret/accessibility 운영 canary
14. AC-10G-9 90일 가속 clock/restart/takeover/long-offline, exact budget stop,
    request secret surface와 3-viewport accessibility 결합 gate
15. AC-10G-10 DB 내부 lineage UUID 기반 machine-local live lease와 복제 DB 동시 실행 차단
16. AC-10G-11 빈 Schedule pre-G8 candidate의 explicit offline lineage adoption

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
custom Web server의 loopback health self-probe가 ready 로그보다 먼저 AriRuntime과 worker를
시작하며 첫 browser 요청에 의존하지 않는다. exact binding의 일시 readiness
장애는 Host terminal로 오판하지 않고 defer하며, Web terminal Run/assistant/Event를 한
mutation으로 먼저 봉인한 뒤 Host를 정산한다. Host 정산 retry와 Web/Host 상태 mismatch에서
Provider 재호출 0 및 잘못된 ack 0을 검증했다.
terminal commitment는 남은 Task 상태 hash까지 포함하며 ACK-loss replay에서 결과,
assistant, Event와 Task 변조를 모두 거절한다. 사용자 취소 의도는 Host 호출 전에
Store에 기록하고 scheduled terminal/Task를 원자적으로 닫는다.

AC-10G-8C에서 Host due dispatch부터 Web claim/renew, immutable package instruction load,
실제 Provider 실행과 exact ACK까지의 결합 canary를 통과했다. G-9는 clock/restart/takeover,
long-offline, budget, secret과 accessibility 운영 gate를 닫았다. v1은 계속 `internal`
Project만 허용하며 지원 범위 밖은 fail closed한다. 세부 계약은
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
누적 검증해 page 밖 누락·중복·역전·손상도 fail closed한다. S7 당시 계약은 protocol v6, Host
`0.4.7-ac10f-s7`, DB schema v10이었다. AC-10G-3의 protocol v5/Host `0.4.6-ac10g3`은 당시
migration evidence로 보존한다.

focused API/server 6 files / 67 tests, Host/runtime 4 files / 98 tests(실제 임시 DB
AgentHostServer restore client round-trip 포함), UI state 9 tests와 Schedule E2E 9건이 통과했다. 강화 restore
시나리오는 desktop/768px/360px에서 통과했다. 강화 전체 실행 중 복원과 무관한 모바일 Host
장애 격리 시나리오가 한 번 timeout됐으나 동일 빌드 단독 재실행은 통과했다. 이어 현재 트리의
`npm run check`도 secret scan, typecheck, Agent Host build, full lint, Vitest 235 files / 1,712
tests 중 234 files·1,709 tests 통과(1 file·3 tests 의도된 skip), production build와 exact Host
`0.4.7-ac10f-s7`/protocol v6/schema v10 restart recovery까지 통과했다.

AC-10G-4는 notification created/state/project/project+state 목록을 네 partial expression
index로 분리하고 필터 조합별 SQL을 exact index에 고정했다. unrelated aggregate 100,000건의
query-plan canary에서 네 조합 모두 전용 index를 사용하고 임시 정렬이 0이었다. schema v11은
명시적 offline v10→v11 transaction과 데이터 보존 v11→v10 schema rollback을 제공하며
sidecar·hard-link·DDL failure를 fail closed한다. browser ACK/defer는 operation UUID 기반 Host
durable command와 동일 body 1회 재시도로 응답 유실 뒤 중복 전이 0에 수렴한다. 현재 계약은
protocol v7, Host `0.4.8-ac10g4`, DB schema v11이다. 전체 gate는 Vitest 238 files /
1,729 tests 중 237 files·1,726 tests 통과(1 file·3 tests 의도된 skip), production build와
exact Host restart recovery를 통과했고 notification/Schedule Playwright 12/12도 세 viewport에서
통과했다.

AC-10G-5는 일반 Work plan이 durable `awaiting-approval`에 진입한 뒤 Host가 exact
Project/Thread/Run과 plan revision을 확인하고 content-free `approval-required` aggregate,
outbox와 channel job을 한 transaction으로 기록한다. 동일 operation response와 새 operation replay는
notification 1건으로 수렴하며 알림 Host 장애가 Work를 실패시키거나 승인 gate를 우회하지 않는다.
또한 exact metadata/file identity와 PID 부재를 두 번 검증한 stale maintenance lock만 다음 획득에서
자동 회수한다. 실제 child process 생존 중 거절→강제 종료→자동 회수와 원본 보존, malformed evidence
보존을 검증했다. 현재 계약은 protocol v8, Host `0.4.9-ac10g5`, DB schema v11이며 전체 gate는
Vitest 238 files / 1,733 tests 중 237 files·1,730 tests 통과(1 file·3 tests 의도된 skip),
production build·exact Host restart recovery와 notification/Schedule Playwright 12/12를 통과했다.

AC-10G-6는 startup pending-scope recovery를 Host SQLite의 fixed-name durable lease로 감싸고,
다른 Web process의 신규 scope prepare가 동일 immediate transaction에서 active lease를 확인하도록
했다. begin lost-response replay는 expiry를 연장하지 않고 같은 epoch/expiry를 반환하며, renew/end는
exact owner+epoch로 fenced된다. recovery는 각 page와 최종 반환 전에 lease를 재검증하여 만료·takeover
뒤 성공을 보고하지 않는다. 집중 Host/client/coordinator/DB 회귀 9 files / 160 tests가 통과했다.
현재 계약은 protocol v9, Host `0.4.12-ac10g12`, DB schema v11이다.
같은 최종 트리의 `npm run check`는 Vitest 238 files / 1,737 tests 중 237 files·1,734
tests 통과(1 file·3 tests 의도된 skip), production build와 exact Host restart recovery를
통과했고 notification/Schedule Playwright 12/12도 세 viewport에서 통과했다.

Windows 사용자 세션 desktop adapter/consumer는 연결되어 격리 실표시 canary를 통과했다. Ari 서버 종료
뒤에도 독립 실행되는 OS service와 원격 Web Push는 없다. trusted addon을 사용할 수 없는 Web writer의
schema v1 marker, pre-G8 cross-volume DB move와 동시 DB clone 운영 fence도 남는다.

AC-10G-7A는 현재 지원하는 v10→v9 image rollback의 canonical unlink/link gap을 제거했다.
검증된 displaced 원본이 존재하는 동안 restore image를 canonical 경로 위로 atomic rename하며,
post-replacement 실패도 displaced 원본의 atomic rename으로 되돌린다. 교체 전·후 injected failure와
maintenance-lock 집중 회귀 40/40이 통과했다. crash-left alias/PID reuse와 DB lineage namespace는
뒤이은 G-7B/C 및 G-8A에서 각각 닫았다.
같은 최종 트리의 `npm run check`는 Vitest 238 files / 1,739 tests 중 237 files·1,736
tests 통과(1 file·3 tests 의도된 skip), production build와 exact Host
`0.4.10-ac10g6`/protocol v9/schema v11 restart recovery를 통과했다.

AC-10G-7B는 hard-link 전에 lock owner/PID, canonical/candidate/alias basename과 두 file
identity를 single-link durable marker로 fsync한다. dead owner를 두 번 확인하고 exact 교체 전/후
조합만 descriptor/path identity로 정리한다. 교체 전/후 process-death와 marker 변조를 포함한 집중
회귀 43/43이 통과했다. G-7C는 새 Windows marker에 Broker-authenticated process creation
FILETIME을 기록하고 설치된 검증 addon의 exact PID+creation 비교로 재사용 PID를 구별한다.
focused G7C 회귀 57/57과 설치 canary의 exact=true/reused=false를 통과했으며 PowerShell/PATH
probe는 보안 경계에 추가하지 않았다.
같은 최종 트리의 `npm run check`는 Vitest 238 files / 1,742 tests 중 237 files·1,739
tests 통과(1 file·3 tests 의도된 skip), production build와 exact Host restart recovery를
통과했다.

AC-10G-8A는 DB 내부 UUID lineage에서 request namespace를 파생한다. DB 이동은 같은 namespace를,
같은 경로의 독립 DB 교체는 새 namespace를 사용한다. 기존 path-hash namespace는 exact owner를
검증한 read-only source이며 DB-referenced blob만 새 namespace에 복사하고 원본은 보존한다.
DB/request store/server 집중 회귀 4 files / 67 tests가 통과했다. 당시에는 pre-G8 cross-volume
move와 동시 DB clone을 자동 판정하지 않았다.

AC-10G-8B는 page-independent desktop delivery consumer 계약을 추가했다. content-free fixed copy와
hashed replacement ID만 native adapter에 전달하고 exact display receipt 뒤 ACK, 실패 시 defer한다.
launcher-owned 사용자 세션 consumer, HMAC heartbeat/PID capability와 고정 Windows balloon adapter를
연결했다. 격리 DB 실표시 canary는 desktop `delivered`, browser `disabled`, Provider call 0으로 통과했다.

AC-10G-8C는 실제 Provider Scheduled Work의 fail-closed preflight를 추가했다. 격리 root,
Provider/model 선택, 명시적 최대 3-call 확인, durable settlement와 usage telemetry 요구를 모두
검사하며 preflight 자체의 실제 Provider 호출은 0이다. 수정 후 승인 재실행은 Researcher, Verifier,
Main Agent final synthesis에 정확히 3회 Codex `gpt-5.6-terra/low`를 호출했다. Provider role은
`researcher`, `verifier`, `synthesizer`였고 schedule ACK, defer 0, completed projection과 `cli_reported`
input 41,711 / output 141 / total 41,852가 모두 통과했다.

AC-10G-9는 실제 Provider 호출 없이 반복 가능한 운영 canary를 추가했다. 90개 daily occurrence,
5회 DB close/reopen, 매 회 scheduler epoch takeover와 backward pre-due probe, 7일 long-offline jump에서
dispatch 90건·중복 0을 확인했다. 100 microusd exact 정산 뒤 다음 Agent attempt는
`budget_exhausted`로 차단됐고 request canary는 sidecar에만 존재해 SQLite/public projection 누출이
0이었다. 집중 Vitest 6 files / 77 tests와 notification/Schedule Playwright 12/12가 통과했다.
현재 전체 gate는 Vitest 243 files / 1,759 tests 중 241 files·1,755 tests 통과, 2 files·4 tests
의도된 skip, production build와 exact Host restart recovery까지 green이다.
AC-10G-10은 DB 내부 lineage UUID에서 path-independent machine-local execution lease를 파생한다.
Host는 Runtime/Schedule recovery 전에 lease를 획득하고 안전한 drain 뒤에만 해제한다. 서로 다른
path root의 동일 DB 복제본은 두 번째 Host가 `database_lineage_in_use` 503으로 차단되고, 첫 Host
정상 종료 또는 exact stale-owner hard kill 뒤 인계된다. 집중 2 files / 20 tests가 통과했다.
lineage 발급 전에 이미 각각 초기화되어 서로 다른 UUID가 된 pre-G8 복제본은 자동 상관하지 않는다.
같은 최종 트리의 `npm run check`는 Vitest 244 files / 1,763 tests 중 242 files·1,759 tests 통과
(2 files·4 tests 의도된 skip), production build와 exact Host `0.4.11-ac10g10`/protocol v9/
schema v11 restart recovery까지 green이다.
AC-10G-11은 자동 상관 대신 운영자가 canonical/candidate를 명시하는 offline preflight/apply를
추가했다. current schema·single-link·sidecar 0, candidate Schedule 0건과 빈 request namespace를 모두
검증한 뒤에만 path-free confirmation token을 발급한다. exact apply는 lineage와 durable audit를 한
transaction으로 변경하며 same-token replay가 같은 receipt로 수렴한다. G-10/G-11 집중 2 files /
10 tests가 통과했다. 예약 데이터/request bytes가 있는 divergent clone은 계속 fail closed한다.
같은 최종 트리의 `npm run check`는 Vitest 245 files / 1,769 tests 중 243 files·1,765 tests 통과
(2 files·4 tests 의도된 skip), production build와 exact Host `0.4.11-ac10g10`/protocol v9/
schema v11 Gateway restart recovery까지 green이다.
둘 이상의 Web process에서 startup recovery와 lifecycle prepare의 process 외부 상호배제는
AC-10G-6에서 Host lease와 transaction guard로 추가했다. 다른 process의 prepare를 자동 대기열로
전환하지는 않으며 recovery 중에는 retry 가능한 503으로 fail closed한다.
AC-10G-12는 Schedule/request bytes 보유 divergent candidate의 content-free inventory, explicit
offline quarantine와 Host-start 503 fence를 추가했다. 자동 병합이나 원본 삭제는 하지 않는다.
AC-10G-13은 composition v3에 Project 민감도를 policy-hash로 고정하고 모델 선택, scope commitment,
Host durable task privacy class와 실행 시점 Project 대조까지 동일 값을 전달한다. legacy v1/v2는
`internal`로 유지하고 public/confidential은 해당 등급을 허용하는 exact Provider/Runtime이 없으면
생성 전에 fail closed한다. G12/G13 집중 검증 8 files / 62 tests와 synthetic Forge Host-crash+
credential-revoke canary가 통과했다. 전체 gate는 247 files / 1,784 tests 중 245 files·1,780 tests
통과, 2 files·4 tests 의도된 skip이며 production build, exact Host restart와 notification/Schedule
Playwright 12/12도 green이다. 현재 exact Host는 `0.4.12-ac10g12`/protocol v9/schema v11이다.

따라서 AC10-01~09는 loopback 지원 범위에서 충족한다. 브라우저와 launcher child에서 분리된
알림 실행은 CurrentUser DPAPI bootstrap과 `\Ari\AgentCloud`/`\Ari\NotificationConsumer`
Interactive/Limited 로그온 작업으로 설치했다. machine service와 로그오프 뒤 실행, AC-07 실제
원격 canary는 별도 후속이며 현재 UI/API에서 지원 범위로 표시하지 않는다.

운영 준비로 독립 notification/Web Push read-only preflight와 Forge disaster canary deterministic
plan preflight를 추가했다. 전자는 설치된 두 로그온 task와 DPAPI/DACL을 secret projection 없이
검증해 desktop `ready:true`를 반환한다. 후자는 exact HTTPS origin/repository/SHA/canary branch/
draft/revoke-recovery 계획을 hash로 고정한다. 같은 plan으로 실제 GitHub branch push 직후 Host를
1회 종료하고 restart reconciliation/replay 중복 push 0, Ari credential 제거 뒤 별도 branch 0,
복원 뒤 Draft PR #3을 확인했다. provider-side token 폐기는 disposable canary token 부재로 수행하지
않았다. AC-07 loopback/remote 정책 집중 11/11도 재통과했으나 OpenVPN `10.8.0.12`로 해석되는
사용자 통제 private FQDN이 없어 listener는 열지 않았다.

AC-10G-12 후속 startup 보강은 AriRuntime 전체를 Next instrumentation bundle에서 제거하고
custom Web server가 listener 직후 loopback `/api/health`를 self-probe하도록 전환했다. probe가
`storage: ready`와 `ok|degraded`를 확인하기 전에는 ready를 출력하지 않으며, 실패 body는 로그에
투영하지 않고 listener를 닫는다. 격리 Demo production-server canary가 `ready/ok/storage ready`로
통과했고 production build의 whole-project NFT 경고가 제거됐다. 최종 분리 gate는 secret scan,
typecheck, Host build, full lint, Vitest 247 files / 1,784 tests 중 245 files·1,780 tests 통과
(2 files·4 tests 의도된 skip), 경고 없는 production build와 exact Host
`0.4.12-ac10g12`/protocol v9/schema v11 restart recovery까지 green이다.

CurrentUser 작업 활성화 전환은 별도 read-only cutover preflight로 고정했다. preflight는
3100/3210 listener, safe Host health, writer marker 개수와 정지 상태의 DB schema만 확인한다.
활성 Host의 live DB는 열지 않고 legacy Host면 명시적 정상 종료를 요구하며, 정지 뒤 marker
recovery와 v10→v11 offline migration은 사용자가 각각 공식 명령으로 실행해야 한다.
`start:agent-cloud:user-tasks`도 같은 preflight를 선행해 구형 Web/Host나 schema에서 작업을
시작하지 않는다.

실제 v10 전환에서 구형 Host 강제 종료 뒤 nonempty WAL/SHM이 남아 v11 migration이
`active_sidecar`로 fail closed하는 경로를 확인했다. 전용 stopped-WAL-v10 recovery는 offline
maintenance lock, regular single-link source/sidecar, exact schema 10을 확인하고 logical backup을
먼저 만든 뒤 SQLite TRUNCATE checkpoint와 DELETE journal 전환을 수행한다. backup/schema/data
보존 및 sidecar 0 검증 전에는 성공하지 않는다. CurrentUser AgentCloud 작업은 dev/HMR 대신
설치 시 생성한 production build를 실행하며, 활성화 명령은 exact Host와 Web `/api/health`
둘 다 준비될 때만 성공한다. exact Host만 남은 상태도 `partial_host_activation`으로 차단한다.

2026-08-10에는 CurrentUser 운영용 authenticated stop/restart 계약을 추가했다. stop은 먼저
현재 listener가 exact Host인지 확인한 뒤에만 메모리의 DPAPI credential로 shutdown을 요청하고,
notification stop-file과 두 Scheduled Task를 정리한다. 3100/3210 listener와 writer marker가 모두
0이 아니면 성공하지 않는다. production Web child는 launcher parent PID를 감시해 parent 종료 시
자체 listener를 닫으므로 Task Scheduler parent만 끝나고 Web가 남는 orphan 경로도 제거했다.
실제 사용자 설치에서 연속 두 번의 restart canary가 `stopped:true`와 exact Host/Web 재활성화로
수렴했으며 credential projection은 0이었다.

같은 날 실제 Web UI를 read-only로 점검해 등록 Provider 3개, ready 모델 경로 4개와 current Agent
4개가 Host state에서 복구되는 것을 확인했다. Antigravity `gemini-3.6-flash-high` Research Agent는
tools capability와 `web-search` grant를 보유했다. 설정 UI의 오래된 R4C 미래 안내를 제거하고,
manual/auto binding의 실제 Runtime·tools 준비 상태와 “출처 evidence가 없으면 완료 판정하지 않음”을
동적으로 표시한다. 상단 Coder/workspace/Forge 3개 카드는 전체 Research/Chat readiness가 아니라
Git 기반 코드 변경 Work 준비 조건임을 명시한다.

이 보강 뒤 secret scan, typecheck, Agent Host build, full lint, Vitest 248 files / 1,788 tests 중
246 files·1,784 tests 통과(2 files·4 tests 의도된 skip), production build와 격리 Gateway restart
recovery를 재검증했다. 승인된 정상 중지→build→CurrentUser 재활성화가 listener/marker orphan 0,
exact Host/Web health로 수렴했다. 실제 Web 설정에서 새 코드 Work/Research readiness 문구가 보이고
오래된 R4C 문구와 console 오류가 0임을 확인했다.

2026-08-10 후속 역할 라우팅 보강에서는 사용자가 설정에서 만든 단일 역할 Planning Agent를
초기 plan, clarification 재계획과 승인 전 plan revision에 실제로 연결했다. exact Planning
Agent revision/provider/model/reasoning은 `plannerAgentAssignment`로 Run metadata에 고정되고,
Web 우측 실행 패널은 Main Agent와 Planning Agent를 별도 카드로 투영한다. 최종 synthesis는
계속 대화창에서 선택한 Main Agent가 담당한다. 전용 Planning Agent가 없으면 기존 Main
fallback을 유지하지만, 등록된 Planning Agent가 실행 불가능하면 조용히 fallback하지 않고
conflict로 차단한다. 현재 DAG가 실행하지 않는 Tester/Architect/Deployer/Usage Monitor/
Synthesizer/custom 역할은 기본 Settings editor에서 실행 준비 중으로 명시하고 선택을 막았다.

같은 변경을 CurrentUser production build로 정상 배포했다. stop 단계는 3100/3210 listener와
writer marker 0, credential projection 0으로 수렴했고, 재활성화는 Host
`0.4.12-ac10g12`/protocol 9/schema 11과 Web `ok/ready`를 확인했다. 실제 Web에서
Planning Agent 기본 템플릿 1개, 새 Agent 기본 역할 Main, Tester 비활성, Planning 편집기의
Research 전용 안내 미표시와 browser console warning/error 0을 확인했다.

2026-08-10 다음 specialist 역할 slice에서는 interactive Work DAG를
`tester`와 `architect`까지 확장했다. Architecture Agent는 구조·경계·확장성·보안·운영 위험을
검토하고, Test Agent는 테스트 계획과 제공된 실행 증거를 검증한다. Test Agent가 명령을 실제
실행했다고 주장하려면 runtime 결과에 직접 실행 증거가 있어야 한다. 두 역할은 독립 task일 때
기존 concurrency gate 안에서 병렬 실행되며 exact Agent revision/provider/model/reasoning과 결과가
Run task/event/usage 이력에 남는다. Settings에는 복제 가능한 system template을 추가했고 등록
모델과 Runtime의 server-owned supported role도 동일하게 갱신했다. Deployer/Usage Monitor/
Synthesizer/custom은 별도 권한·telemetry 계약 전까지 계속 실행 준비 중으로 유지한다. 집중 검증은
9 files / 91 tests와 typecheck를 통과했으며 실제 Provider 호출과 사용자 Registry mutation은
수행하지 않았다.

승인된 production 전환은 정상 stop에서 listener/marker 0과 secret projection 0을 확인한 뒤
production build와 CurrentUser task start로 완료했다. 재활성화 결과는 Host
`0.4.12-ac10g12`/protocol 9/schema 11, Web `ok`/storage `ready`다. 실제 Settings에서
Planning/Test/Architecture template, Test/Architecture 선택 가능 상태, Deployer/Usage Monitor
비활성 상태를 확인했으며 편집 내용을 저장하지 않아 사용자 Registry는 변경되지 않았다.

2026-08-10 예약 Work 역할 parity slice에서는 생성·명시적 재고정의 전문 역할을
Research/Coder/Test/Architecture/Analyst로 확장했다. Web editor와 strict mutation schema,
Host composition allowlist, Web projection/usage validator가 같은 canonical 역할 계약을 사용한다.
Test/Architecture는 각각 별도 durable specialist Task로 기록되고 모든 specialist 이후 기존
Verifier→Main synthesis 경계를 유지한다. exact Agent/package/provider/model/runtime/reasoning/
permission 고정과 평가·publish preflight를 우회하지 않으며 구성 불가는 저장 전에 fail closed한다.
기존 composition/DB schema는 generic versioned role ID를 사용하므로 migration과 protocol bump는
없다. 집중 검증은 9 files / 99 tests와 typecheck를 통과했으며 실제 사용자 예약, Registry 변경,
Provider 호출은 수행하지 않았다.

후속 production UI gate에서 Schedule panel과 editor의 오래된 `internal` 전용 Project 필터를
함께 제거했다. 격리 production Playwright 9/9는 desktop/768px/360px에서 public/internal/
confidential Project 선택, 5개 전문 역할, paused-first CRUD/rebind/conflict, overflow 0과
serious/critical axe violation 0을 확인했다. 정상 stop→build→CurrentUser 재활성화는
listener/marker 0과 secret projection 0을 유지했고 exact Host
`0.4.12-ac10g12`/protocol 9/schema 11, Web `ok`/storage `ready`로 수렴했다. 실제 production
dialog도 5개 역할, footer viewport 안, body/dialog overflow 0, console warning/error 0을
확인한 뒤 저장 없이 닫았다.

2026-08-11 Usage Monitoring specialist slice에서는 기존 UsageEntry와 `summarizeUsage` 계약 위에
Project 범위의 bounded read-only snapshot을 추가했다. `threadId`/`runId`/`taskId` 소유권으로
귀속되는 attempt만 선택하고 전역 probe, 다른 Project와 unscoped entry는 제외한다. 실제 측정
source가 없는 token/cost 총계는 생략하며 unavailable count를 0으로 바꾸지 않는다. provider/model/
Agent breakdown은 각각 최대 50행이고 생략 행 수를 함께 보존한다.

interactive planner와 clarification schema, Registry Runtime, Provider router 및 Settings template은
`usage-monitor`를 실제 역할로 인식한다. Agent에는 snapshot과 고정 분석 지시만 전달하며 대화 이력,
원래 objective, 승인 피드백, dependency 결과, 경로와 내부 ID를 주입하지 않는다. snapshot loader가
실패하면 Provider 호출 전에 task를 fail closed한다. schema/DB/protocol/version 변화, 실제 Provider
호출, 사용자 Registry mutation은 없다. 이 시점에는 Scheduled Work parity를 다음 gate로 남겼다.
집중 8 files / 84 tests와 전체 Vitest 249 files 중 247 passed / 2 skipped,
1,798 tests 중 1,794 passed / 4 skipped, typecheck, Host build, full lint와 secret scan이 통과했다.

승인된 production 전환은 정상 stop에서 3100/3210 listener와 writer marker 0, secret projection 0을
확인한 뒤 Next production build와 CurrentUser task 재활성화로 완료했다. exact Host
`0.4.12-ac10g12`/protocol 9/schema 11과 Web `ok`/storage `ready`가 복구됐다. 실제 Settings에서
Usage Monitoring template, 선택 가능한 `usage-monitor`, 실행 연결 설명과 활성 등록 버튼을
확인했으며 저장하지 않아 사용자 Registry mutation은 0이다. 1280×720에서 dialog/page 가로
overflow와 console warning/error도 0이었다. 남은 역할 후속은 Scheduled Work parity다.

이어진 Scheduled Work parity에서는 canonical specialist 순서를 Research/Coder/Test/Architecture/
Usage Monitoring/Analyst 6개로 확장했다. Web editor와 strict mutation schema, Host composer,
Store projection 및 Runtime execution이 같은 역할 집합을 사용한다. frozen exact Agent/package/
provider/model/runtime/reasoning/permission binding을 유지하고, Usage task에는 Project aggregate
snapshot과 고정 분석 지시만 전달하며 예약 원문은 주입하지 않는다. 모든 specialist 뒤 기존
Verifier→Main synthesis와 replay no-recall 계약을 유지한다.

집중 9 files / 91 tests, 전체 Vitest 249 files 중 247 passed / 2 skipped와 1,798 tests 중
1,794 passed / 4 skipped, typecheck, Agent Host build, changed-file lint와 secret scan이 통과했다.
정상 stop→production build→CurrentUser start는 listener/marker/secret projection 0과 exact Host
`0.4.12-ac10g12`/protocol 9/schema 11, Web `ok`/storage `ready`로 수렴했다. 격리 production
Playwright 9/9는 desktop/768px/360px의 6-role editor, CRUD/rebind/conflict, accessibility와
overflow gate를 통과했다. 실제 사용자 Schedule, Registry mutation과 Provider 호출은 0이다.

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

## Deployment Readiness Agent 장기 작업 묶음

2026-08-11 기준 `deployer`를 Interactive Work와 Scheduled Work의 실제 specialist로 연결한다.
서버는 Project 활성 상태, workspace/Forge 준비도와 검증된 완료 Work 수만 집계한 content-free
snapshot을 제공한다. Agent package에 tool 또는 workspace grant가 있어도 실행 요청에서는 모두
제거하며 snapshot 부재는 Provider 호출 전에 실패한다.

Scheduled Work canonical 순서는 Research/Coder/Test/Architecture/Usage Monitoring/Deployment
Readiness/Analyst 7개다. Host graph는 선택된 specialist 뒤 Verifier→Main synthesis를 유지한다.
외부 `deploy`/`merge`/`delete`는 R3 review-only로 남고 R2 exact approval endpoint로 실행할 수
없다. schema/protocol/version, credential 및 외부 상태 변경은 없다. 코드 집중 회귀 이후 남은
최종 gate는 집중 11 files/114 tests, 전체 Vitest 248 passed/2 skipped files 및
1,800 passed/4 skipped tests, typecheck, Host build, full lint, secret scan과 Schedule
desktop/768px/360px production Playwright 9/9가 통과했다. 정상 CurrentUser stop→start는
listener/writer/secret projection 0에서 Host `0.4.12-ac10g12`/protocol 9/schema 11,
Web `ok`/storage `ready`로 복구됐고 public Registry의 enabled Deployer seed 1개를 확인했다.

후속 긴 작업 묶음은 서버 증거에서 strict `DeploymentProposal`을 만들고 public projection,
Review 패널과 Forge modal에 연결한다. 제안은 항상 non-executable이며 rollback/배포 전·후 health와
exact payload 승인을 필수 확인으로 표시한다. Forge prepare/execute는 서버 completion assessment의
`completed/passed`를 추가로 요구한다. R2 push/Draft PR·MR의 기존 exact hash·connection revision·
idempotency 경계와 R3 차단은 유지한다. 세부 계약은
`docs/agent-cloud/deployment-proposal-approval-spec.md`를 따른다.

이 후속 묶음은 2026-08-11 전체 `npm run check`에서 250 passed/2 skipped files,
1,808 passed/4 skipped tests, production build와 Host restart canary를 통과했다. focused production
Playwright는 Review 증거, ready CTA, Forge modal non-authorization, Run 3-stage DAG와 axe를 3/3으로
검증했다. 실제 외부 호출과 mutation은 수행하지 않았다.

다음 묶음은 verified worktree artifact의 bounded relative-path 명명 규칙으로 rollback,
pre-deploy-health, post-deploy-health 근거 존재 개수만 분류한다. exact payload는 항상 사용자 승인
필요 상태다. 기존 Host `forge_write_actions` journal에 read-only Run 목록 RPC를 추가하고 Web은
repository/connection/correlation/idempotency/credential을 제거한 승인 payload hash와 외부 receipt
hash만 Review에 표시한다. DB/global Host protocol version 변경은 없으며 실제 외부 mutation 없이
desktop/768px/360px production E2E 3/3을 통과했다.

이어지는 증거 강화 묶음은 기존 managed workspace post-materialization readback을 durable Task
metadata의 content-free receipt로 연결한다. receipt는 commit과 모든 artifact path/hash/byte를
canonical SHA-256 commitment로 봉인하되 본문을 저장하지 않는다. rollback과 pre/post health는
strict JSON 구조와 passed check를 요구하며 이름만 맞는 파일은 `unverified`다. Forge prepare와
execute는 payload hash와 aggregate evidence commitment를 함께 반복 검증하여 승인 뒤 artifact,
receipt 또는 commit drift를 Host 호출 전에 차단한다. 실제 deploy/merge/delete와 원격 mutation은
계속 범위 밖이다. R2 push/Draft PR·MR은 rollback과 pre-health를 선행 조건으로 사용하고,
post-health는 실제 배포 뒤 충족할 후속 항목으로 표시하여 배포 전 검토가 순환 차단되지 않게 한다.

실제 CurrentUser production 수동 점검에서는 Settings의 사용자 Agent 4개와 Workbench의 Ari 기본
구성을 합산한 값이 모두 `등록`으로 보이는 의미 충돌을 확인했다. Workbench 요약을 `구성`으로
정정하고 각 카드에 `Ari 기본 제공` 또는 `사용자 등록` 출처를 표시했다. Deployment Readiness는
사용자 Registry를 자동 변경하지 않고 Settings의 복제 가능한 템플릿으로 제공된다. 최신 production
교체 뒤 desktop/768px/360px Web IDE Playwright는 18 passed/6 intentional skipped, 실패 0이었고,
실제 열린 페이지에서도 새 용어·출처와 console warning/error 0을 확인했다.
후속 axe 점검에서 스크롤 가능한 Agent fleet의 키보드 진입점 누락을 발견해 focusable list와
focus-visible outline을 추가했고 desktop/768px/360px accessibility·overflow 집중 회귀 3/3으로
serious/critical violation 0을 확인했다.
기존 Inbox 키보드 테스트는 화면 제목 중복으로 잘못 통과할 수 있던 조건을 제거하고 Inbox pane
전환 자체를 먼저 확인하도록 결정론화했다. 최종 Web IDE·Schedule·notification 결합 production
Playwright는 30 passed/6 intentional skipped, 실패 0으로 통과했다.

Trusted Deployment Health Runner 후속 묶음은 서버가 완료·검증된 Run, Deployer Task,
rollback evidence와 현재 Git commit으로만 exact pre/post invocation을 구성한다. 브라우저는 path,
commit, provenance를 지정하지 못하며 R2 `always` 승인 뒤에만 immutable stdio bundle이 실행된다.
Runtime Broker에는 저장소 소스 트리 RX 대신 root/`.git` traverse와 `HEAD`/현재 ref의 비상속 read만
부여한다. Review는 artifact byte/SHA-256과 strict attestation을 재검증한 content-free 이력만 표시한다.
2026-08-11 최종 `npm run check`는 254 passed/2 skipped files, 1,829 passed/4 skipped tests와
secret scan, typecheck, Agent Host build, full lint, Next production build, Host restart canary를
통과했다. desktop/768px/360px Review production E2E 3/3, 최신 CurrentUser production 재배포,
실제 설치 Broker check 3개와 root/descendant orphan 0, 격리 임시 DB exact R2·journal restart
readback canary도 통과했다. 외부 Provider 호출과 Forge mutation은 각각 0이며 usage telemetry는
`unavailable`이다. 이 slice의 전체 gate와 production 기준선은 완료 상태다.

AC10-08 후속 감사에서는 7개 Scheduled specialist가 화면에 보이는 것만 검증되고 실제 create와
rebind payload는 Research 1개만 확인하던 coverage 공백을 발견했다. production E2E를
Research/Coder/Test/Architecture/Usage Monitoring/Deployment Readiness/Analyst 전부 선택하는
시나리오로 강화했다. mock Host도 create/rebind 요청의 canonical 역할 집합을 authoritative detail
readback에 반영하게 고쳐 생성→조회→빈 집합 차단→재고정의 동일성을 검증한다. 집중 production
Playwright는 desktop/768px/360px 3/3으로 통과했다.

다음 증거 강화 slice는 모델/Deployer가 작성한 health JSON을 독립 실행 증거로 오인하지 않도록
Trusted Deployment Health Runner 경계를 도입한다. exact `mcp:deployment-health` R2 invocation은
항상 사용자 승인을 요구하며 immutable Windows stdio bundle, Runtime Broker read-only workspace,
Host journal provenance와 결합된다. MCP 원본은 strict 검증 뒤 content-free attestation으로 교체하고
원본 buffer를 0으로 덮어쓴다. sanitizer가 없는 adapter와 request/result/runtime/catalog drift는
artifact 저장 전에 차단한다.

native `deployment-health-1.0.1-win32-x64` build는 `/W4 /WX`로 통과했고 현재 workspace commit과
고정 loopback Web/Host check가 passed였다. commit drift와 미등록 profile은 failed/error로
거절했으며 manifest/catalog/executable hash preflight도 green이다. Agent Studio는 R0~R3 Tool
risk를 보존하고 R2 신규 runtime을 `always` 승인으로 기본 구성하도록 보강했다. production bundle
Playwright는 5 passed/4 intentional skipped다. 이후 exact hash가 고정된 Program Files bundle과
catalog를 설치하고 capability/runtime을 R2/always/read로 실제 등록·probe·활성화했다. Broker actual
launch에서 세 check passed와 root/descendant orphan 0을 확인했다. 소스 트리 전체 RX 대신
저장소/.git traverse와 HEAD/current-ref만 비상속 read하는 최소 ACL로 축소했다.

전용 Run API는 서버가 현재 commit, 완료·검증된 Run, completed Deployer task와 verified rollback
evidence에서 invocation/provenance를 구성한다. Review는 pre/post 준비 뒤 exact commit/payload hash를
보여주고 별도 승인 시에만 실행한다. 임시 DB Agent Host canary는 durable prepare→approve→Broker
execute→artifact→DB reopen readback을 통과했으며 raw arguments, path와 원본 result는 journal/public
response에 남지 않았다. responsive production E2E는 desktop/768px/360px 3/3이다. runner usage는
실측 telemetry가 없어 `unavailable`이다. 최종 전체 gate와 최신 production 재배포, 설치 Broker 및
durable journal canary까지 통과했다.
세부 규격은
`docs/agent-cloud/trusted-deployment-health-runner-spec.md`를 따른다.
