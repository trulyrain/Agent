# Orca 분석과 Ari 적용 결정

## 분석 범위

- 저장소: [stablyai/orca](https://github.com/stablyai/orca)
- 분석 commit: `a4cfc82d69a1d5123f5270cd64e2f45a80b25383`
- package version: `1.4.142-rc.1`
- 분석일: 2026-07-15
- 확인 영역: runtime RPC, orchestration SQLite/coordinator, PTY daemon/history, worktree, pane layout, Agent config/permissions, GitLab/GitHub, remote server/Web client
- 라이선스: MIT. 코드를 직접 재사용할 경우 저작권 및 라이선스 고지를 보존해야 한다.

공개 문서에서 orchestration은 Experimental, remote server는 Beta다. 따라서 문서화된 CLI/RPC 경계만 adapter 후보로 보고 내부 TypeScript module은 안정된 SDK로 취급하지 않는다.

### 2026-07-16 GitHub 재검증

설치된 GitHub connector로 commit `69c14fadceee8218858759890481b0b606caae55`의 다음 구현을 추가 확인했다.

- `tui-agent-selection.ts`: 탐지된 CLI Agent, 비활성 Agent, 사용자 기본 Agent를 분리하고 명시적 우선순위로 fallback한다.
- `tui-agent-detection-commands.ts`: Agent별 탐지 명령과 필수 명령, runtime별 지원 여부를 서버 측 probe로 계산한다.
- `AgentSettingsDialog.tsx`: Agent 관리는 별도 설정 surface이며 default와 custom command를 관리한다.
- `orca-runtime-files.ts`: 파일 접근은 worktree identity, authorized path, 상대경로, 크기 제한, MIME allowlist, watcher 수명을 runtime이 통제한다.
- `runtime-file-client.ts`: 원격 소유 worktree 밖의 경로를 거부하고 text read, binary preview, chunk download를 구분한다.
- `FileExplorer.tsx`: 파일 탐색기는 active worktree를 기준으로 tree, search, watcher, preview tab을 결합한다.

따라서 Ari도 `ProviderConnection -> ModelProfile`과 `RuntimeProfile -> AgentDefinition`을 합치지 않는다. CLI가 설치되었다는 사실은 runtime availability일 뿐 model catalog나 Agent 권한을 자동 승인하는 근거가 아니다.

주요 공식 문서:

- [CLI overview](https://www.onorca.dev/docs/cli/overview)
- [Orchestration](https://www.onorca.dev/docs/cli/orchestration)
- [Remote Orca Servers](https://www.onorca.dev/docs/remote-servers)
- [Tabs, panes and split layouts](https://www.onorca.dev/docs/model/tabs-panes-splits)
- [Session restore](https://www.onorca.dev/docs/model/session-restore)
- [Agents feed](https://www.onorca.dev/docs/activity)
- [Worktrees](https://www.onorca.dev/docs/model/worktrees)

## 결론

Orca 전체 포크보다 **Ari-native control plane + 교체 가능한 execution adapter**가 적합하다.

- 차용: PTY 복구, worktree 안전성, pane tree, dispatch 완료 권한, decision gate
- Ari 자체 구현: Main Agent, model routing, Run 격리, 승인/예산/usage, 개인비서 domain, GitLab-first Review, Web/PWA
- 선택적 연결: exact version을 고정한 `OrcaRuntimeAdapter`
- 금지: Orca 내부 class 직접 import, Orca DB를 Ari source of truth로 사용, 광범위 YOLO option을 Ari 권한 정책으로 간주

## 1. 지속형 PTY daemon

Orca는 UI와 별도 Node daemon이 PTY를 소유한다. UI 종료·업데이트·renderer crash 후에도 process를 유지하고 Unix socket/Windows named pipe와 token으로 접근한다. control과 stream 경로, output sequence, authoritative snapshot, legacy protocol adapter가 있다.

소스:

- [daemon-init.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/daemon/daemon-init.ts)
- [daemon-server.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/daemon/daemon-server.ts)
- [daemon types](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/daemon/types.ts)
- [session.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/daemon/session.ts)

유용한 패턴:

- bounded pending output와 slow consumer pause/resume
- 정상 종료 후 timeout을 둔 강제 종료
- 삭제 session의 잘못된 재부착을 막는 tombstone
- session snapshot과 sequence로 중복/누락 조정
- UI보다 긴 process 수명

Ari는 이 패턴을 native Agent Host에 구현한다. stable session ID와 ephemeral PTY handle을 분리하고 handle을 영속 foreign key로 사용하지 않는다.

## 2. terminal history와 복구

Orca는 warm attach와 cold restore를 구분한다. cold restore는 이전 process를 부활시키는 것이 아니라 새 shell에 이전 화면과 scrollback을 보여 주는 것이다.

History는 checkpoint와 incremental log, generation/sequence 검증, atomic rename, torn-tail/gap detection을 사용한다. 불일치하면 log를 억지로 replay하지 않고 checkpoint-only로 저하한다.

소스:

- [daemon-pty-adapter.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/daemon/daemon-pty-adapter.ts)
- [history-manager.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/daemon/history-manager.ts)
- [history-reader.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/daemon/history-reader.ts)

Ari UI는 `reattached`, `history_restored`, `interrupted`, `resumable`, `disconnected`를 구분한다. transcript가 보인다는 이유로 Agent가 여전히 실행 중이라고 표시하지 않는다.

## 3. runtime RPC와 원격 server

Orca runtime은 repository, worktree, terminal, Git, browser, mobile, orchestration을 제공한다. local NDJSON socket/named pipe와 선택적 WebSocket transport, device token, application E2EE, mobile scope allowlist가 있다.

소스:

- [runtime-rpc.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/runtime-rpc.ts)
- [unix-socket-transport.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/rpc/unix-socket-transport.ts)
- [ws-transport.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/rpc/ws-transport.ts)
- [mobile-socket-wiring.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/rpc/mobile-socket-wiring.ts)

다만 `OrcaRuntimeService`는 책임이 큰 중앙 class다. Ari는 Web Gateway, scheduler, terminal, workspace, Forge, policy를 명확한 service/contract로 나눠 변경과 failure domain을 줄인다.

## 4. orchestration

Orca가 제공하는 핵심:

- Task dependency와 ready/dispatched/completed/failed/blocked 상태
- status, dispatch, worker_done, escalation, decision_gate, heartbeat message
- dispatch attempt와 failure circuit breaker
- decision gate
- heartbeat와 coordinator loop
- `taskId + dispatchId + terminal/pane identity`로 오래된 완료 거부

소스:

- [types.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/orchestration/types.ts)
- [db.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/orchestration/db.ts)
- [coordinator.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/orchestration/coordinator.ts)
- [lifecycle-reconciliation.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/orchestration/lifecycle-reconciliation.ts)

중요한 한계:

1. `decompose()`가 LLM으로 Task를 생성하는 Main Agent가 아니다. Task가 이미 있어야 한다.
2. task/message/dispatch/gate가 명시적 `run_id`로 격리되지 않는다.
3. active coordinator의 memory/persisted state 불일치 복구가 약할 수 있다.
4. 관련 여러 SQL state transition이 하나의 명시적 transaction이 아닌 경로가 있다.
5. dependency가 강한 relational edge/cycle constraint가 아니다.
6. worker_done/heartbeat의 일부가 prompt 협력에 의존한다.
7. capability, model, cost, quota, reasoning, privacy 기반 routing이 없다.

Ari는 Orca DB를 이식하지 않는다. `Run -> Task -> Attempt -> Dispatch`를 명시하고 모든 record를 Run에 격리한다. 상태 전이와 outbox를 같은 transaction에 넣고 scheduler lease/epoch와 idempotency를 사용한다.

## 5. worktree 안전성

Orca에서 재사용 가치가 가장 높은 영역이다.

- 실제 Git worktree와 parent/child lineage
- base/compare ref, sparse checkout, setup/archive hook
- 생성 provenance와 partial creation rollback
- PTY 종료 후 teardown
- main worktree, root/home, repository 상위 경로 삭제 거부
- ownership/provenance 및 `.git` 역참조 검사
- nested worktree가 있으면 부모 삭제 거부
- 미병합 branch 보존과 expected HEAD 확인

소스:

- [worktree RPC](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/rpc/methods/worktree.ts)
- [git/worktree.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/git/worktree.ts)
- [worktree-removal-safety.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/worktree-removal-safety.ts)
- [worktree-teardown.ts](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/worktree-teardown.ts)

Ari는 `GitWorktreeWorkspaceBackend`와 일반 개인비서용 `ScopedFolderWorkspaceBackend`를 분리한다. Worktree는 동시 변경 격리이지 보안 sandbox가 아니다.

## 6. Agent와 모델

Orca는 통합 model API platform보다 설치된 Agent CLI를 PTY에서 실행하는 platform에 가깝다. Codex, Gemini, Antigravity, Claude 등 Agent마다 detection, launch, prompt injection, readiness가 다른 compile-time 설정을 가진다.

- [TUI Agent config](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/shared/tui-agent-config.ts)
- [TUI Agent permissions](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/shared/tui-agent-permissions.ts)

광범위한 skip-permission/yolo option을 기본으로 사용하는 Agent가 있어 Ari의 세 권한 모드와 그대로 호환되지 않는다. Ari는 다음을 분리한다.

- `ProviderConnection`
- `ModelProfile`
- `RuntimeProfile`
- `AgentDefinition`
- `AgentSession`
- `ExecutionSnapshot`

CLI option은 runtime convenience일 뿐 authority가 아니다. Ari policy와 trusted action broker가 실제 capability를 다시 강제한다.

## 7. UI/UX

채택할 패턴:

- worktree별 pane tree와 persisted divider/focus
- terminal/editor/browser/diff/review를 같은 workbench surface로 배치
- 전체 Agent activity feed와 unread/working/waiting 상태
- line/hunk diff review와 Agent feedback
- warm reattach와 history-only restore
- 모바일을 full IDE가 아닌 remote triage 도구로 사용

Ari의 개선:

- `Project = repository`로 고정하지 않음
- Chat/Work/Agent IDE 통합
- structured Timeline과 raw terminal 이중 표현
- Agents fleet와 Attention Inbox 분리
- native Task DAG/decision gate/approval UI
- model/reasoning/permission/usage를 Agent와 독립 표시
- GitLab MR과 GitHub PR을 중립 Review UI로 제공
- 여러 attempt를 diff/test/verifier/cost로 비교

관련 문서:

- [Agents and sessions](https://www.onorca.dev/docs/model/agents-sessions)
- [Diff viewer](https://www.onorca.dev/docs/review/diff-viewer)
- [Annotate AI Diff](https://www.onorca.dev/docs/review/annotate-ai-diff)
- [Mobile companion](https://www.onorca.dev/docs/mobile)

## 8. GitLab과 GitHub

Orca는 `gh`와 `glab` 기반으로 GitHub와 GitLab을 모두 지원하고 self-managed GitLab host도 처리한다.

- [GitHub client](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/github/client.ts)
- [GitLab client](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/gitlab/client.ts)
- [GitLab RPC](https://github.com/stablyai/orca/blob/a4cfc82d69a1d5123f5270cd64e2f45a80b25383/src/main/runtime/rpc/methods/gitlab.ts)

Ari는 GitLab-first를 선택하되 domain을 GitLab 전용으로 만들지 않는다. 첫 단계는 로컬 Git/worktree, 두 번째는 GitLab read, 세 번째는 승인된 write/webhook, 네 번째는 GitHub App parity다.

Self-managed GitLab은 공식 Linux 배포와 적지 않은 자원을 요구하므로 Windows PC 초기 운영의 필수 구성으로 넣지 않는다. GitLab.com private repository, 기존 사내 GitLab, 별도 Linux VM을 우선한다.

## 통합 선택지

| 선택지 | 장점 | 위험 | 결정 |
|---|---|---|---|
| Orca 전체 포크 | 기능을 빠르게 많이 확보 | Electron 결합, upstream merge, Ari domain 제약 | 채택하지 않음 |
| 내부 module import | 일부 daemon 재사용 | private API 파손과 빌드 결합 | 채택하지 않음 |
| 필수 sidecar | 기존 runtime 활용 | 두 source of truth와 split-brain | 채택하지 않음 |
| CLI/RPC adapter | 제한된 PoC와 fallback 가능 | version/schema/auth 의존 | 선택적 PoC |
| 패턴을 Ari-native로 구현 | Web-first와 정책/데이터 완전 제어 | 초기 구현량 | 전략적 코어 |

## 선택적 Orca adapter 수용 조건

- exact version pin과 protocol/capability negotiation
- loopback/private endpoint, 인증 실패 시 fail closed
- 모든 response/event JSON schema validation
- start, prompt, cancel, attach, output resume, reconcile
- timeout, stale handle, circuit breaker
- UI/runtime kill 후 상태를 정확히 분류
- idempotency wrapper와 duplicate event 방지
- terminal/event secret redaction
- Windows path/Unicode/process tree 시험
- feature flag와 Ari-native fallback
- adapter가 없어도 core Chat과 다른 runtime 정상

하나라도 충족하지 않으면 production dependency로 승격하지 않는다.

## Ari가 Orca보다 나아졌다고 판정할 기준

1. LLM plan 생성과 deterministic validation을 모두 제공한다.
2. 모든 orchestration 상태가 Project/Run에 격리된다.
3. Agent/runtime/model/reasoning/permission이 독립적으로 versioning된다.
4. stale dispatch가 Task를 완료시킬 수 없다.
5. crash 뒤 외부 side effect가 중복되지 않는다.
6. 성공, 실패, fallback, cancel의 usage source가 모두 보인다.
7. 일반 비서 작업과 Git worktree 작업을 같은 Project에서 선택적으로 사용한다.
8. terminal 없이도 Timeline/Inbox/Review만으로 진행과 개입 지점을 이해한다.
9. GitLab-first와 GitHub parity가 같은 provider-neutral contract를 통과한다.
10. custom Agent를 평가, canary, version, rollback할 수 있다.
