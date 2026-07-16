# Ari Agent Cloud 저장소 작업 지침 제안

이 파일은 Terra Phase 1 기준선 commit/tag가 만들어진 뒤 루트 `AGENTS.md`의 **현재 임무**를 전환할 때 사용할 제안이다. 현재 작업 지침을 자동으로 무효화하지 않는다.

## 현재 임무

- 구현 범위는 `docs/agent-cloud/registry-workspace-spec.md`의 `AC-01A`부터 `AC-01D`까지다.
- 순서는 `AC-01A -> AC-01B -> AC-01C -> AC-01D`이며 acceptance가 실패한 묶음을 완료라고 하지 않는다.
- AC-02 Agent Host, SQLite 전환, PTY, 파일 write/delete/upload, Git worktree 생성, 원격 Forge write는 시작하지 않는다.

## 먼저 읽을 문서

1. `docs/agent-cloud/README.md`
2. `docs/agent-cloud/registry-workspace-spec.md`
3. `docs/agent-cloud/work-breakdown.md`
4. `docs/agent-cloud/acceptance-matrix.md`
5. `docs/agent-cloud/target-architecture.md`
6. `docs/agent-cloud/orca-analysis.md`
7. 기존 `docs/implementation/terra-phase-1/final-report.md`
8. `docs/security.md`, `docs/architecture.md`, 루트 `README.md`

## 구현 불변조건

- Browser/React가 filesystem, CLI, secret을 직접 소유하거나 실행하지 않는다.
- Provider, Model, Runtime, Agent Definition, Workspace Binding을 별도 versioned 객체로 유지한다.
- 기존 환경변수 설정은 migration seed이며 raw secret을 읽어 browser에 반환하지 않는다.
- 파일 API는 `workspaceId + relativePath`만 받고 canonical/real path와 symlink/junction 경계를 검사한다.
- linked folder는 기본 read-only다. 첫 단계에서 rename/write/delete/upload control은 disabled와 목표 단계를 표시한다.
- provider/runtime probe 하나의 실패가 catalog 전체를 실패시키지 않는다.
- unsupported model/reasoning/runtime/role 조합은 dispatch 전에 fail closed한다.
- `AriJsonStore` 변경은 단일 atomic mutation, schema version, backup/rollback, restart round-trip을 지킨다.
- bootstrap `WorkspaceBackend`는 AC-02에서 Agent Host RPC로 교체 가능해야 한다.
- loopback-only와 기존 승인/감사/usage 의미를 약화하지 않는다.

## 검증

- 각 묶음 뒤 typecheck와 관련 unit/integration test를 실행한다.
- AC-01 최종 gate는 기존 `npm run check`, 전체 E2E, 신규 registry/workspace security negative test다.
- 360px, 768px, desktop에서 Settings와 파일 preview를 확인한다.
- secret canary가 browser payload, error, log, fixture, Git diff에 없어야 한다.
- 사용량 telemetry가 없으면 `unavailable`로 기록한다.

## Git 안전

- Phase 1 baseline을 보존하는 전용 `codex/agent-cloud-ac01` branch에서 작업한다.
- 실제 사용자 workspace를 migration/E2E fixture로 사용하지 않는다. 테스트별 임시 root를 사용한다.
- 기존 dirty 변경이나 사용자 파일을 삭제·덮어쓰지 않는다.
