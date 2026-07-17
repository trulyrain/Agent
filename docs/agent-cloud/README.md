# Ari Agent Cloud 설계 패킷

상태: **AC-01·AC-02A·Provider/Agent Settings 완료, AC-03A Host-owned Codex Runtime 안전 기반 구현 중**
작성 기준일: 2026-07-16  
Orca 분석 기준: `stablyai/orca` commit `a4cfc82d69a1d5123f5270cd64e2f45a80b25383`

## 결론

Ari는 Orca 전체를 포크하지 않는다. Orca의 검증된 실행 패턴인 독립 worktree, 지속형 PTY daemon, 재연결 가능한 terminal, pane tree, dispatch 완료 권한 검증은 차용한다. Ari의 장기 코어는 다음 원칙으로 별도 구현한다.

1. **Web-first Agent Cloud**: 브라우저는 제어 화면이고 실제 LLM, CLI, Git, shell, browser 작업은 사용자 PC의 Agent Host가 수행한다.
2. **Agent와 모델의 분리**: Provider, Model, Runtime, Agent Definition, Agent Session을 별도 객체로 관리한다.
3. **내구성 있는 오케스트레이션**: 모든 Task, Attempt, Dispatch, Approval, Usage는 Project와 Run에 격리하고 재시작 후 복구한다.
4. **정책 우선 실행**: LLM은 계획을 제안하지만 권한, 예산, 경로, 네트워크, Git 원격 작업은 결정론적 정책 계층이 승인한다.
5. **GitLab-first, provider-neutral**: 로컬 Git/worktree를 먼저 완성한 뒤 GitLab adapter를 첫 Forge 구현으로 제공하고 GitHub adapter를 같은 계약 위에 추가한다.
6. **구조화 이벤트 + 원본 terminal**: 사용자는 Timeline에서 진행을 이해하고, 필요할 때만 raw terminal로 내려간다.
7. **확장 가능한 맞춤형 Agent**: instructions, capability, runtime/model 정책, 도구, 승인 정책, 예산을 버전 관리한다.

Orca는 선택적 runtime adapter로만 검증한다. `orca serve` 또는 JSON CLI를 Ari의 `RuntimeAdapter` 뒤에서 사용할 수 있는지 PoC하되, 내부 Electron 모듈을 Ari 코어에 직접 의존시키지 않는다.

## 문서 구성

- [Orca 분석](./orca-analysis.md): 채택할 구조, 보완할 한계, 통합 결정
- [목표 아키텍처](./target-architecture.md): Agent Host, 데이터 계약, terminal, Git/Forge, 보안, UI
- [Registry와 Workspace 전환 규격](./registry-workspace-spec.md): 설정 기반 Provider/Model/Runtime/Agent 관리와 서버 파일 브라우저의 첫 구현 계약
- [다음 단계 AGENTS 제안](./AGENTS.proposed.md): Phase 1 기준선 뒤 활성화할 저장소 작업 지침
- [구현 순서](./work-breakdown.md): 현재 Phase 1 이후의 단계별 작업과 의존성
- [수용 기준](./acceptance-matrix.md): 단계별 완료 판정과 금지 조건
- [모델 제공자·Agent 오케스트레이션 구현 계획](./provider-agent-orchestration-plan.md): Settings 기반 실제 Provider 연결, Agent 역할/모델 배정, 고정 Chat/Work 대화와 실행 이력
- [AC-02A 실행 규격](./ac02a-execution-spec.md): 별도 Host, SQLite WAL, lease/outbox/idempotency와 migration 계약
- [AC-02A 완료 보고서](./ac02a-final-report.md): AC02-01~05 검증 evidence, rollback과 알려진 제한
- [AC-03A Codex Runtime 실행 규격](./ac03a-codex-runtime-execution-spec.md): Provider 기준선 뒤 Agent Host가 소유할 첫 Codex JSONL session의 상태·RPC·보안·검증 계약

## 현재 구현과의 관계

현재 Ari에는 대화, LLM 기반 plan 생성, specialist 역할, verifier/synthesizer, provider routing, usage와 별도 Agent Host/SQLite WAL 기반 durable state가 있다. AC-03A에서는 RuntimeSession schema, interrupt recovery, fsync·상한·checkpoint 검증 framed output, fake supervisor, Host RPC와 승인 정책을 재검증하는 Web read/cancel 경계까지 구현했다. 전체 `npm run check`와 Playwright 59건이 통과했지만, 실제 Codex process와 인증된 메모리 전용 raw prompt ingress, process-tree 종료, message/Usage reconciliation은 아직 Next.js의 기존 일회성 provider 경로에서 분리되지 않았다. 따라서 AC-03A나 지속형 terminal·worktree·원격 Forge 완료를 주장하지 않는다.

이 설계는 기존 `docs/implementation/terra-phase-1`을 대체하지 않는다. 다음 순서를 강제한다.

```text
Terra Phase 1 acceptance 전부 통과
  -> 기준 commit/tag 고정
  -> Agent Cloud 전용 branch 생성
  -> AC-00 PoC와 계약 구현
  -> 이후 단계 진행
```

Phase 1 acceptance가 끝나기 전에 Agent Cloud production 코드를 현재 변경 파일에 섞지 않는다. 이 문서 묶음만 미래 단계의 기준선으로 추가한다.

## 첫 번째 목표 시나리오

첫 vertical slice는 기능 개수를 늘리는 대신 전체 경계를 한 번 관통한다.

1. 사용자가 Ari에서 Git 저장소와 목표를 선택한다.
2. Main Agent가 plan과 Task DAG를 제안하고 사용자가 승인한다.
3. Scheduler가 로컬 LLM 조사 Agent와 Codex 구현 Agent를 각각 선택한다.
4. 두 Agent가 서로 다른 worktree와 terminal session에서 병렬 실행한다.
5. 모든 질문과 위험 작업은 Inbox에 모이고 정책에 따라 승인된다.
6. Verifier가 diff와 테스트를 검증한다.
7. 승인 후 trusted Git broker가 branch를 push하고 GitLab draft MR을 만든다.
8. Agent Host를 재시작해도 Run, terminal transcript, worktree, 승인 및 사용량이 중복 없이 복구된다.

이 시나리오를 통과하기 전에는 모바일 원격 제어, Browser Lab, Agent marketplace를 우선 구현하지 않는다.

## 운영 전제

- 초기 배포는 `127.0.0.1` 전용이다.
- Agent Host는 Windows 사용자 PC에서 실행되고 브라우저가 shell을 직접 실행하지 않는다.
- 외부 접속은 별도 보안 단계 전까지 열지 않는다.
- GitLab은 우선 GitLab.com private project 또는 기존 사내 GitLab을 사용한다. 현재 PC에 전체 GitLab을 설치하는 것을 선행 조건으로 삼지 않는다.
- ChatGPT Plus와 Google AI Pro 구독은 각각 공식 CLI/runtime 경계에서 사용한다. OpenAI API와 Gemini API 과금은 구독과 별도이므로 키와 billing이 확인된 연결만 활성화한다.
- 비밀 값은 source, 브라우저 응답, terminal 명령행, 로그에 저장하지 않는다. 기존에 노출된 임시 키는 교체 대상이다.

## 비목표

- Orca UI의 픽셀 단위 복제
- Electron 애플리케이션으로 전환
- terminal 출력 문자열을 Task 완료의 유일한 근거로 사용
- Agent 프로세스에 GitLab/GitHub credential 직접 전달
- Windows PC에 GitLab CE를 자동 설치
- 첫 단계부터 인터넷에 Agent Host 공개
- 텔레메트리가 없는 구독 실행의 token 또는 비용을 임의로 추정해 확정값처럼 표시

## 의사결정 요약

| 항목 | 결정 |
|---|---|
| Main Agent | LLM planner + deterministic validator/scheduler 조합 |
| 지속 실행 | Next.js와 분리된 Ari Agent Host |
| 구조화 저장 | SQLite WAL, Agent Host 단일 writer |
| terminal | `node-pty`/ConPTY + xterm.js + sequence 기반 재연결 |
| layout | 재귀형 pane tree와 workspace별 저장 |
| orchestration | Run 격리 Task DAG, Attempt/Dispatch lease, heartbeat, decision gate |
| 모델 선택 | capability/privacy/quality/quota/cost/latency/reliability 기반 server-side routing |
| Agent 정의 | 동적·버전형 registry, 모델 및 runtime과 분리 |
| Git | worktree per attempt, trusted Git broker |
| Forge | provider-neutral contract, GitLab first, GitHub second |
| Orca | 선택적 adapter PoC, 코어 의존 금지 |
| 원격 | 로컬 완성 후 private network + device auth |
