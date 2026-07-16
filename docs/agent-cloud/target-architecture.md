# Ari Agent Cloud 목표 아키텍처

## 1. 시스템 경계

브라우저는 사용자 인터페이스이며 사용자 PC 자원을 직접 다루지 않는다. 모든 LLM, CLI, PTY, 파일, Git, browser automation은 Agent Host가 소유한다. Next.js Web과 Agent Host를 분리해 UI 재시작이나 HTTP request 종료가 실행 중 Agent를 죽이지 않게 한다.

```mermaid
flowchart LR
    U["Browser / PWA"] -->|"HTTPS + WebSocket"| W["Ari Web Gateway"]
    W -->|"authenticated local RPC"| H["Ari Agent Host"]

    subgraph H["Ari Agent Host - Windows service/process"]
      O["Main Orchestrator"]
      S["Durable Scheduler"]
      P["Policy / Approval / Budget"]
      R["Agent & Model Registry"]
      T["Terminal Broker"]
      G["Workspace / Git Broker"]
      F["Forge Broker"]
      M["Model Gateway"]
      E["Event / Usage / Artifact Store"]
      O --> S
      S --> P
      S --> R
      S --> T
      S --> G
      S --> M
      G --> F
      S --> E
    end

    T --> C1["Codex / Gemini / custom CLI"]
    M --> C2["Local LLM / direct APIs"]
    F --> C3["GitLab / GitHub"]
    G --> C4["Repositories / worktrees"]
```

초기에는 Web Gateway와 Agent Host가 같은 PC와 사용자 계정에서 실행된다. 원격 PWA는 로컬 기능과 보안 수용 기준이 끝난 후 추가한다.

## 2. 프로세스 구성

### Ari Web Gateway

- Chat/Work/Agents/Inbox/Repository/Usage/Settings UI
- session, CSRF/origin, WebSocket 인증
- command 및 approval 요청의 schema 검증
- structured event와 terminal stream multiplexing
- 비밀 또는 OS credential을 browser에 전달하지 않음
- DB를 직접 수정하지 않고 Agent Host API만 사용

### Ari Agent Host

- Windows background process 또는 service
- Run lease, queue, retry, idempotency, recovery의 유일한 소유자
- PTY process tree와 terminal history 소유
- workspace 경계와 command policy 강제
- provider/CLI/Forge probe 및 health 관리
- SQLite의 유일한 writer

### Runtime process

- direct model call, Codex, Gemini CLI, Antigravity, custom Agent 등 교체 가능한 adapter
- workspace와 capability grant만 전달받음
- Git 원격 credential을 직접 받지 않음
- structured event를 우선 제공하고 raw output을 별도 기록

## 3. Main Agent

Main Agent는 단일 LLM 모델명이 아니다. 다음 네 구성요소의 조합이다.

1. **Planner**: 목표를 질문, acceptance criteria, Task DAG, 예상 capability로 변환한다.
2. **Deterministic validator**: cycle, schema, dependency, privacy, budget, 권한, workspace 충돌을 검사한다.
3. **Scheduler/dispatcher**: 실행 가능한 Task에 Agent/runtime/model/workspace를 배정한다.
4. **Verifier/synthesizer**: 결과를 증거와 acceptance 기준으로 검증하고 최종 응답을 합성한다.

Planner가 만든 계획은 실행 명령이 아니다. validator를 통과하고 필요한 plan approval을 받은 immutable plan revision만 dispatch할 수 있다.

## 4. Agent, 모델, runtime 분리

```text
ProviderConnection
  └─ ModelProfile

RuntimeProfile
  └─ AgentDefinition@version
       └─ AgentSession
            └─ ExecutionSnapshot
```

### ProviderConnection

접속 및 신뢰 경계다. 예: 사내 OpenAI-compatible endpoint, OpenAI API, Gemini API. endpoint, auth reference, network policy, health와 quota를 가진다. secret 원문은 OS vault에 있고 객체에는 `secretRef`만 둔다.

### ModelProfile

실제 model ID와 revision, context, modality, JSON/tool/streaming/reasoning 지원, latency, 평가 점수, 가격 또는 quota 정보를 가진다. UI에는 provider 아래 model을 표시하되 server probe를 통과한 항목만 선택 가능하게 한다.

### RuntimeProfile

모델 호출 이상의 자체 tool loop를 가진 실행 방식이다.

- `direct-llm`
- `local-llm`
- `codex-cli` 또는 향후 Codex SDK/App Server
- `gemini-cli`
- `antigravity-sdk`
- `custom-process`
- 선택적 `orca-runtime`

### AgentDefinition

사용자가 확장할 맞춤형 Agent의 버전형 정의다.

- 이름, 설명, 역할, instructions hash/version
- required/preferred capability
- 허용 runtime query와 model query
- 기본 reasoning effort와 fallback
- tool 및 MCP allowlist
- workspace backend
- permission/approval policy
- budget/concurrency/timeout/retry
- privacy/sensitivity 허용 등급
- verifier 및 output schema

### ExecutionSnapshot

Run 재현과 감사에 필요한 실제 값을 고정한다. `agentVersion`, `runtimeVersion`, requested/resolved model, reasoning, policy hash, tool grant, base commit, environment fingerprint를 저장한다.

## 5. 서버 측 모델 라우팅

선택 순서는 hard constraint와 scoring을 분리한다.

### Hard constraint

- 데이터 민감도와 provider 신뢰 경계
- Task가 요구하는 modality/tool/workspace capability
- runtime 및 model 실제 가용성
- reasoning effort 지원 여부
- 남은 budget/quota와 provider concurrency
- network/offline 정책
- 사용자가 명시적으로 고정한 model/runtime

### Scoring

```text
score = qualityFit
      + reliability
      + privacyPreference
      + cacheAffinity
      - normalizedCost
      - predictedLatency
      - recentFailurePenalty
      - quotaPressure
```

가중치는 Project policy에 둔다. 코딩, 조사, 요약, vision 등 Task class별 benchmark를 별도로 축적한다. Router가 fallback하면 모든 실패 attempt도 usage와 reason을 남긴다.

구독 CLI가 정확한 비용을 제공하지 않으면 비용을 0으로 확정하지 않는다. usage 측정 출처는 `provider_reported | cli_reported | estimated | unavailable` 중 하나로 표시한다.

## 6. 오케스트레이션 도메인

```text
Project
 ├─ Conversation
 ├─ RepositoryBinding
 └─ Run
     ├─ PlanRevision
     ├─ Task
     │   └─ Attempt
     │       └─ Dispatch
     │           └─ AgentSession
     ├─ DecisionGate / Approval
     ├─ Artifact
     ├─ RunEvent
     └─ UsageAttempt
```

모든 orchestration record는 `projectId`와 `runId`를 가진다. 전역 Task나 전역 reset은 허용하지 않는다.

### Task, Attempt, Dispatch

- `Task`: 사용자가 승인한 목표, dependency, acceptance criteria
- `Attempt`: 특정 Task를 특정 전략으로 시도한 실행 단위
- `Dispatch`: scheduler가 Agent session과 workspace lease에 실제 배정한 단위

완료 authority는 다음 전체가 일치해야 한다.

```text
runId + taskId + attemptId + dispatchId + agentSessionId + schedulerEpoch
```

retry가 시작되면 이전 dispatch의 완료, heartbeat, tool result는 audit event로는 남지만 현재 Task 상태를 바꾸지 못한다.

### 내구성

- coordinator는 TTL이 있는 durable lease와 증가하는 epoch를 사용
- 상태 전이와 outbox event는 같은 DB transaction에서 기록
- 모든 외부 action은 idempotency key와 payload hash 사용
- process 시작 시 active Run, PTY, worktree, Forge 상태를 reconcile
- dependency는 별도 edge table과 cycle 검사 사용
- heartbeat timeout은 경고만 하지 않고 lease 만료, process probe, 재배정 정책으로 연결

### 구조화 Worker protocol

최소 event 종류:

```text
session.ready
task.started
task.progress
tool.requested / tool.completed
approval.required
question.required
artifact.created
usage.reported
task.completed / task.failed
session.heartbeat / session.exited
```

CLI가 protocol을 직접 지원하지 않으면 adapter가 JSONL, exit code, output artifact를 변환한다. prompt에 “완료를 보고하라”고 지시하는 것만으로 완료를 신뢰하지 않는다.

## 7. 승인과 권한

UI의 세 모드는 중앙 policy profile로 해석한다.

| UI 모드 | 의미 |
|---|---|
| 승인 요청 | 쓰기, network, remote action을 기본 승인 요청 |
| 나 대신 승인 | 명시된 Project policy와 위험 등급 안에서만 자동 승인 |
| 전체 권한 | 해당 로컬 Project/Run의 넓은 grant. 원격 고위험 작업의 강제 승인까지 제거하지 않음 |

권장 위험 등급:

- R0: 읽기 전용, 정책상 자동 가능
- R1: Project 내부의 복구 가능한 파일 변경
- R2: push, Issue 댓글, draft MR, pipeline trigger
- R3: merge, protected branch, 배포, 삭제, 권한/secret 변경

R3는 `전체 권한`에서도 정확한 payload를 보여 주는 명시적 승인을 기본으로 한다. 승인 record에는 action, repo/ref, args, diff/commit SHA, 예상 부작용, rollback, 만료, payload hash가 들어간다. payload가 바뀌면 승인은 무효다.

Capability 예:

```text
workspace.read / workspace.write
shell.exec
git.status / git.diff / git.commit
remote.fetch / remote.push
issue.read / issue.write
change_request.read / create / update / comment / merge
pipeline.read / trigger / retry / cancel
network.egress(host allowlist)
web.read
secret.use(secretRef)
artifact.publish
```

Agent는 자신의 grant를 확대할 수 없다. 실제 shell/Git/Forge action은 trusted broker가 다시 검사한다.

## 8. 저장 구조

### SQLite WAL

Project, Run, Task, Attempt, Dispatch, Agent, Model, Approval, Event metadata, Usage, Forge state를 저장한다. Agent Host 단일 writer 원칙과 versioned migration, backup, integrity check를 사용한다.

Node runtime은 Agent Cloud 단계에서 Node 24 LTS로 올리는 것을 기본안으로 한다. 현재 Node 20 환경을 즉시 변경하지 않고 AC-00 compatibility gate에서 native dependency와 배포 영향을 검증한다.

### 별도 파일 저장

- terminal output: append-only framed log + checkpoint
- artifact: content-addressed file/object directory
- repository/worktree: 관리 root 아래 실제 Git directory
- 큰 event payload: artifact로 저장하고 DB에는 hash/reference

PTY byte stream 전체를 SQLite row로 쌓지 않는다.

## 9. 멀티 terminal

Agent Host는 Windows ConPTY를 `node-pty` 같은 검증된 binding으로 소유하고 Web은 xterm.js로 렌더링한다.

### TerminalSession

- stable `terminalSessionId`
- 재시작마다 바뀔 수 있는 ephemeral process/PTY handle
- `workspaceId`, `agentSessionId`, shell, cwd
- process state와 exit metadata
- output generation/sequence와 last checkpoint
- created/last attached/last output timestamp

WebSocket frame은 channel, sequence, generation, cursor를 가진다. client는 마지막 cursor 이후 replay를 요청하고 gap이면 authoritative snapshot으로 복구한다. slow client가 전체 Agent Host를 막지 않도록 terminal별 buffer limit, pause/resume, snapshot fallback을 둔다.

### Pane tree

surface 종류는 `chat | timeline | terminal | editor | diff | browser | artifact | review`다. 탭 이동, 분할/합치기, divider keyboard resize, focus 순환, 최대화, preset을 지원한다. workspace별 layout과 active focus를 저장한다.

terminal은 디버깅용 원본이고 structured Timeline이 일반 사용자의 기본 화면이다.

## 10. Workspace와 Git

Project는 repository가 아니다. 일반 비서 작업은 `ScopedFolderWorkspaceBackend`, 코딩 작업은 `GitWorktreeWorkspaceBackend`를 사용한다.

권장 Git 흐름:

1. repository를 등록하거나 clone하고 canonical base를 fetch한다.
2. Run/Task의 base SHA를 고정한다.
3. Attempt마다 관리 root 아래 worktree와 lease를 만든다.
4. Agent는 remote credential 없이 local 파일만 수정한다.
5. verifier가 test, diff, secret scan, policy check를 수행한다.
6. 승인 후 Git broker가 branch/commit/push를 수행한다.
7. Forge broker가 draft change request와 pipeline 상태를 동기화한다.
8. 실패/취소의 dirty worktree는 보존한다. clean, expired, unleased이며 Ari ownership이 증명된 worktree만 GC한다.

삭제 안전장치:

- main worktree, repository root, home, workspace root 삭제 거부
- nested worktree가 있으면 부모 삭제 거부
- Ari provenance와 `.git` 역참조가 불일치하면 삭제 거부
- 미병합 branch 자동 삭제 금지
- 실제 resolved path가 관리 root 밖이면 중단

## 11. Forge: GitLab first

Domain은 `ForgeProvider`에 중립적이어야 한다.

```text
probe / authStatus
getRepository / listRepositories
getWorkItem / listWorkItems / commentWorkItem
getChangeRequest / createChangeRequest / updateChangeRequest
listChecks / triggerCheck / retryCheck / cancelCheck
mergeChangeRequest
verifyWebhook / reconcile
```

첫 adapter는 GitLab이다.

- local bootstrap과 개인 구독 환경에서는 공식 `glab` CLI를 사용할 수 있음
- production control은 OAuth Code + PKCE 또는 scope가 제한된 bot/project credential
- GitLab.com, 사내 self-managed host를 모두 지원
- Issue, MR, reviewer/approval, pipeline/job log를 일급 객체로 표시
- webhook은 signature/token, timestamp, delivery/message ID, replay를 검증
- webhook 처리와 state transition은 durable queue/outbox를 사용하고 주기적으로 reconcile

GitHub는 같은 conformance suite로 GitHub App adapter를 추가한다. UI는 GitLab MR/GitHub PR을 `Change Request`, Pipeline/Actions를 `Checks`로 표현하고 provider 고유 정보는 details에만 둔다.

현재 PC에 self-managed GitLab 설치를 기본으로 하지 않는다. 공식 단일 node 권장 자원이 가볍지 않고 Windows native 배포 대상도 아니므로 GitLab.com private repository, 기존 사내 GitLab, 또는 별도 Linux VM을 우선한다.

## 12. Web 정보 구조

```text
Global
├─ Home / Chat
├─ Work
├─ Agents
├─ Inbox
├─ Repositories
├─ Automations
├─ Usage
└─ Settings

Project
├─ Conversations
├─ Runs
├─ Workspaces
├─ Artifacts
└─ Repository / Reviews
```

Desktop workbench:

- 왼쪽: Project, Conversation, Run, Workspace/worktree
- 중앙: universal tab/pane workbench
- 오른쪽: 선택한 Run/Task/Agent/Git/Approval inspector
- 상단: 목표, 연결, 실행 상태, pause/cancel
- 하단: Agent 수, usage, provider health, branch/check 상태

`Agents`는 fleet 상태, runtime, model, Task, cost, heartbeat를 보여 준다. `Inbox`는 질문, 승인, 오류, 검토, 완료처럼 사용자 개입이 필요한 사건만 모으고 답변/승인/거절/교체/retry/replan/diff 이동을 즉시 제공한다.

모바일 PWA는 desktop pane tree를 축소하지 않는다. Inbox, 실행 중 Agent, Run 요약, 짧은 답변/승인, diff 순으로 구성하고 terminal은 필요할 때만 full-screen으로 연다.

## 13. 보안과 원격 접속

초기에는 loopback만 bind한다. 다음을 모두 통과하기 전에는 LAN/Internet bind를 제공하지 않는다.

- TLS 또는 private overlay network
- device pairing, short-lived session, rotate/revoke
- WebAuthn/passkey 또는 동등한 사용자 인증
- WebSocket origin/auth, CSRF, rate limit
- RPC method와 capability allowlist
- secret redaction과 immutable audit
- idle/absolute timeout
- 원격에서는 `전체 권한` 기본 금지
- file path, symlink/junction, UNC, network egress 경계 검증
- backup/restore와 침해 시 credential revoke 절차

권장 첫 원격 경로는 Tailscale/WireGuard 같은 private network다. public tunnel은 별도 위협 모델과 보안 수용 기준 뒤에 둔다.

## 14. 관측성과 사용량

`UsageAttempt`를 provider call 전에 만들고 성공, 실패, cancel, timeout, fallback을 모두 정산한다.

- run/task/attempt/dispatch/agent/runtime/provider/resolved model
- input/output/cache/reasoning/tool token
- request, latency, wall time, tool call
- provider cost 또는 local compute estimate
- 측정 출처와 confidence
- reserved/settled/failed/cancelled

모델 telemetry가 없으면 `unavailable`을 표시한다. terminal text에서 token을 임의 추출해 공식 사용량처럼 저장하지 않는다. subscription quota가 CLI의 공식 surface에 있을 때만 별도 quota snapshot으로 기록한다.

로그에는 correlation ID를 넣되 prompt, secret, file content는 기본 수집하지 않는다. UI는 Project/Run/Agent/Model별 집계와 budget hard stop을 제공한다.

## 15. 확장성

향후 Agent Studio는 다음 package를 생성한다.

```text
agent.yaml
instructions.md
schemas/
evaluations/
skills/
tools/
```

설치 전에 schema, signature/source, tool capability, secret requirement를 검사한다. Agent definition을 수정하면 새 version을 만들고 기존 Run snapshot은 바꾸지 않는다. evaluation과 canary를 통과한 version만 default로 승격하며 즉시 rollback할 수 있어야 한다.
