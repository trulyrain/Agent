# Ari 저장소 작업 지침

이 파일은 이 저장소에서 작업하는 Codex/Terra와 모든 하위 Agent에 적용된다.

## 현재 임무

- Terra Phase 1, AC-01/AC-02A/Provider Settings, AC-03A/AC-03B, AC-04/AC-05, AC-06 Beta와 AC-07 코드 기준선을 보존한다. 실제 원격 canary는 DNS/TLS 장치 선행조건으로 보류하며 현재 검증 범위는 `docs/agent-cloud/ac08-custom-agent-platform-spec.md`의 **AC-08B content-addressed bundle staging 경계**다.
- 작업 순서는 `AC-04/AC-05/AC-06 기준선 -> schema v8→v9 offline migration/rollback -> hash-only device/session journal -> redacted Host RPC -> loopback 관리 API/UI -> WebAuthn pairing/assertion -> authenticated 최소 projection -> 질문/승인 gate -> WebSocket revoke -> mobile PWA -> TLS/private overlay gate -> 실제 원격 canary -> 명시적 remote bind`다. 앞 단계의 테스트가 실패하면 다음 단계 완료를 주장하지 않는다.
- AC-01 Registry/workspace/file browser, AC-02A Agent Host/durable state, Provider/Agent Settings와 exact Chat dispatch 계약을 유지한다.
- 완료된 비대화형 Codex JSONL session은 기준선으로 보존한다. AC-03B shell input은 same-origin transient request와 Host 메모리에서만 전달하고 DB·outbox·로그·오류·browser response에 원문을 넣지 않는다.
- Local Git/worktree와 Forge adapter는 versioned Agent Host 경계에서만 확장한다. 브라우저 대화형 CLI 로그인, Gemini/Claude/Antigravity parity, 실제 원격 Forge write와 배포는 자동으로 시작하지 않는다.
- 실제 키 폐기·발급, CLI 로그인, 외부 Provider/Forge의 상태 변경은 사용자가 수행하거나 명시적으로 승인해야 하는 외부 선행 조건이다. 이를 완료했다고 추정하지 않는다.

## 먼저 읽을 문서

1. `docs/agent-cloud/README.md`
2. `docs/agent-cloud/ac03a-codex-runtime-execution-spec.md`
3. `docs/agent-cloud/provider-agent-settings-final-report.md`
4. `docs/agent-cloud/registry-workspace-spec.md`
5. `docs/agent-cloud/work-breakdown.md`
6. `docs/agent-cloud/acceptance-matrix.md`
7. `docs/agent-cloud/provider-agent-orchestration-plan.md`
8. `docs/agent-cloud/target-architecture.md`
9. `docs/agent-cloud/orca-analysis.md`
10. `docs/agent-cloud/ac02a-final-report.md`
11. `docs/implementation/terra-phase-1/final-report.md`
12. `docs/architecture.md`, `docs/security.md`, 루트 `README.md`
13. `docs/agent-cloud/ac03a-final-report.md`
14. `docs/agent-cloud/ac03b-shell-terminal-execution-spec.md`
15. `docs/agent-cloud/ac04-workspace-git-forge-spec.md`
16. `docs/agent-cloud/ac04-ac05-implementation-report.md`
17. `docs/agent-cloud/ac06-web-agent-ide-beta-report.md`
18. `docs/agent-cloud/ac07-remote-pwa-security-spec.md`
19. `docs/agent-cloud/ac07b-loopback-remote-admin-report.md`
20. `docs/agent-cloud/ac08-custom-agent-platform-spec.md`

지침이 충돌하면 보안 불변조건과 이 파일, Agent Cloud 실행 패킷, 기존 Phase 1 문서, 로드맵 순으로 우선한다.

## 저장소와 Git 안전 규칙

- 시작과 종료 때 `git status --short --branch`를 확인한다. 기존 사용자 변경을 보존하고 관계없는 파일을 고치지 않는다.
- `git reset --hard`, `git clean`, 기존 변경을 버리는 checkout, 무관한 대량 포맷은 금지한다.
- 실제 `data/ari.json`이나 사용자의 `storage/workspaces`로 migration/E2E를 시험하지 않는다. 테스트별 임시 디렉터리와 Demo 모드를 사용한다.
- 새 runtime 의존성, 네트워크 접근, browser binary, native/install script가 필요하면 목적과 위험을 먼저 보고한다. 이번 범위는 기존 의존성으로 구현하며 추가 패키지를 도입하지 않는다.
- 작은 원자적 묶음으로 구현하고 각 묶음 뒤 typecheck와 관련 테스트를 수행한다.

## 아키텍처 불변조건

- Main Agent는 하나의 LLM이 아니라 상태·정책·승인·예산·재시도를 통제하는 결정론적 오케스트레이터다.
- 단일 사용자와 loopback-only 경계는 유지하되, 별도 Agent Host가 SQLite WAL의 sole writer와 durable queue/outbox를 소유한다. Next.js는 인증된 loopback RPC client다.
- 기존 `AriJsonStore`는 AC-02A migration의 읽기 전용 source/rollback 기준선으로 보존한다. 실제 사용자 JSON으로 시험하거나 검증 전 삭제·덮어쓰기하지 않는다.
- `ProviderConnection`, `ModelProfile`, `RuntimeProfile`, `AgentDefinition`, `WorkspaceBinding`을 별도 versioned 객체로 유지한다. 환경변수 기반 기존 Provider는 migration seed로 보존한다.
- 서버 내부 `WorkspaceBackend`를 통한 관리 workspace와 linked-folder의 read-only tree/content/preview/search 계층을 허용한다. 실제 파일 content는 workspace에 두고 store에는 metadata와 hash/reference만 둔다.
- 파일 API는 `workspaceId + relativePath`만 받고 canonical/real path와 symlink/junction 경계를 검증한다. linked-folder는 기본 read-only이며 rename/write/delete/upload는 AC-01 범위 밖이다.
- runtime/provider probe 하나가 실패해도 catalog 전체가 실패하지 않는 partial-health 응답을 유지한다.
- API 입력은 Zod로 검증하고 기존 `ariRuntime.initialize()` 및 `apiError()` 패턴을 따른다. 동적 응답에는 `no-store`를 유지한다.
- 기존 Web metadata 변경은 전환 완료 전까지 `AriJsonStore`의 단일 atomic mutation을 거친다. 새 Host state는 SQLite transaction과 outbox를 한 원자 경계로 변경하며 앱 코드나 테스트가 실제 DB/JSON 파일을 직접 수정하지 않는다.
- schema 변경에는 명시적 버전, 이전 버전 migration, 기본값, round-trip/restart 테스트가 필요하다. 알 수 없는 버전과 손상 데이터는 fail closed하며 원본을 덮어쓰지 않는다.
- Thread 이동은 해당 Thread와 모든 관련 Run의 `projectId`를 하나의 mutation에서 바꾼다. 비종료 Work가 있는 Thread의 이동·삭제는 `409`로 거절한다.
- archive는 비파괴적이다. hard delete는 종속 Message, Run, Task, Event와 관련 Usage reference가 고아로 남지 않게 일관된 정책을 적용하고 테스트한다.
- 재시작 시 active Run/Task를 `interrupted`로 정규화하고 자동 재실행하지 않는 현재 복구 의미, 취소/승인 의미와 감사 이벤트를 약화하지 않는다.

## 보안과 개인정보 불변조건

- 비밀값을 코드, 문서, fixture, snapshot, 로그, 오류, 브라우저 응답 또는 Git에 넣지 않는다.
- `.env.local`의 내용을 읽어 출력하거나 수정하지 않는다. 테스트는 가짜 값과 격리된 환경만 사용한다.
- Settings는 저장된 credential 원문을 절대 반환하거나 다시 표시하지 않는다. raw credential 입력은 loopback same-origin의 set/replace 요청으로만 받고, OS 계정에 묶인 암호화 저장소에 저장한 뒤 메모리에서 즉시 폐기한다.
- `local-only`, cloud fallback 차단, 공급자 origin 고정, redirect 거부, TLS, 중앙 redaction과 Codex 자식 프로세스 환경 allowlist를 약화하지 않는다.
- Agent package manifest, UI 입력과 package 서명 주장은 capability grant가 아니다. 서버 등록 Tool/runtime/secret/network/workspace/risk 정책, 실제 bytes hash와 evaluation을 모두 통과하기 전에는 install·publish·dispatch하지 않는다.
- 비밀로 보이는 값이 발견되면 값을 출력하지 말고 파일 경로와 대응 필요성만 보고한 뒤 해당 범위의 작업을 멈춘다.
- loopback-only 실행을 유지한다. 인증/TLS/tenant 격리 없이 LAN이나 인터넷 공개를 추가하지 않는다.

## UI와 제품 무결성

- 사용자에게 보이는 control은 실제 동작하거나, disabled 상태로 이유와 목표 Phase를 표시해야 한다. 무반응 control과 성공한 척하는 placeholder를 남기지 않는다.
- 실제 Demo/Provider/routing/approval 상태에서 파생되지 않은 `로컬 우선`, `안전`, `중지 가능`, `예산 차단` 문구를 표시하지 않는다.
- dialog/menu/listbox는 keyboard, focus trap/restore, `Esc`, screen-reader label을 지원한다.
- 360px, 768px, desktop에서 본문을 사용할 수 있어야 하며 모바일 첫 진입에서 sidebar와 inspector가 동시에 덮지 않는다.

## 완료 및 보고 규칙

- 최종 게이트는 `npm run check`, 관련 integration/E2E, secret scan과 `docs/agent-cloud/ac03b-shell-terminal-execution-spec.md`의 acceptance다.
- 실패하거나 실행하지 못한 검증이 있으면 AC-03B 완료로 표시하지 않는다. 특히 실제 ConPTY 두 개 병렬 실행, warm attach, process orphan 0과 secret canary 검증 전에는 완료가 아니다.
- 완료 보고는 변경 파일, RuntimeSession/RPC/출력/lease/cancel 경계, prompt·credential 경계, 실제 process/dispatch 범위, 접근성, 보안과 미검증 위험을 포함한다.
- Agent별·Model별 사용량은 제품 또는 실행 환경이 실제로 측정한 값만 보고한다. telemetry가 없으면 `측정 불가`라고 쓰고 추정하지 않는다.
