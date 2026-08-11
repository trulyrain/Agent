# Ari Agent Cloud AC-01 완료 보고서

작성일: 2026-07-16  
브랜치: `codex/agent-cloud-ac01`  
기준선: `terra-handoff-baseline` (`09f98a9`)

## 판정

AC-01A부터 AC-01D까지 구현했고 `AC01-01`~`AC01-11`을 모두 충족했다. AC-02 Agent Host/SQLite, PTY, 파일 write/delete/upload, Git worktree 생성, Forge write, SSE/message branch는 시작하지 않았다.

## 수용 기준 evidence

| ID | 결과 | Evidence |
|---|---|---|
| AC01-01 registry | 충족 | `src/core/registry.ts`, `src/server/registry/registry.test.ts` |
| AC01-02 snapshot | 충족 | 모든 신규 Run의 `ExecutionSnapshot`; v1/v2 migration의 `legacy-unresolved`; store/orchestrator test |
| AC01-03 capability | 충족 | model owner/capability/reasoning dispatch 전 검증과 router negative test |
| AC01-04 partial health | 충족 | 독립 provider/runtime probe와 timeout/failure fixture |
| AC01-05 Settings CRUD | 충족 | Provider/Model/Runtime/Agent API·Settings UI·E2E; raw credential strict reject/redaction |
| AC01-06 CLI detection | 충족 | Codex/Gemini/Claude Code/Antigravity 독립 probe fixture; 한 실패가 catalog를 중단하지 않음 |
| AC01-07 model reasoning | 충족 | model별 reasoning catalog, Settings/Composer 선택, unsupported API/E2E 거부 |
| AC01-08 workspace boundary | 충족 | traversal, drive/UNC/device/ADS, symlink/junction escape negative unit/API E2E |
| AC01-09 read-only files | 충족 | linked-folder read-only, tree/search/metadata/text/Markdown/JSON/image/PDF/download 제한 unit/API E2E |
| AC01-10 preview tabs | 충족 | tab 열기·drag reorder·닫기·session restore·Project 교차 오염 방지 UI E2E |
| AC01-11 migration | 충족 | v1→v2→v3, v2→v3 backup/round-trip/restart, workspace 없는 Project 보존 test |

## 구현 경계

### Registry

- `ProviderConnection`, `ModelProfile`, `RuntimeProfile`, `AgentDefinition`, `AgentSession`, `WorkspaceBinding`을 별도 versioned 객체로 저장한다.
- 환경 기반 provider/runtime/model은 seed/reconcile되며 사용자가 끈 상태를 재시작 후에도 보존한다.
- Agent 수정은 이전 version을 남기고 새 current version을 만든다.
- browser DTO는 raw `secretRef`, credential, 환경변수 이름과 immutable endpoint 원문을 반환하지 않는다.
- Run은 requested/resolved provider/model/reasoning, Agent/Runtime/Model revision과 policy hash를 고정한다.

### Workspace와 파일

- `WorkspaceBackend`만 filesystem에 접근하고 React/browser는 `workspaceId + relativePath` API만 사용한다.
- managed root 기본값은 `ARI_WORKSPACE_ROOT`; 없으면 현재 사용자 profile의 `.ari/workspaces`다.
- managed Project 구조는 `files/`, `artifacts/`, `runs/`, `worktrees/`이고 stable Project ID를 사용한다.
- linked-folder는 read-only이며 절대경로 원문을 browser 응답으로 반환하지 않는다.
- text preview 1 MiB, image/PDF preview 10 MiB, download 50 MiB, tree page 200개, search scan 500개/result 100개 제한을 적용한다.
- image/PDF는 extension뿐 아니라 signature를 확인한다. invalid UTF-8과 unknown binary preview는 거부한다.
- 업로드·이름 변경·삭제는 disabled이며 AC-03 이후 승인/audit/recovery와 함께 활성화한다.

## API

- `GET /api/registry`
- `POST /api/registry/:collection`
- `PATCH|DELETE /api/registry/:collection/:id`
- `POST /api/registry/diagnostics`
- `GET /api/workspaces`
- `POST /api/projects/:projectId/workspace-bindings`
- `GET /api/workspaces/:workspaceId/tree`
- `GET /api/workspaces/:workspaceId/files/metadata`
- `GET /api/workspaces/:workspaceId/files/content`
- `GET /api/workspaces/:workspaceId/files/preview`
- `GET /api/workspaces/:workspaceId/files/download`
- `GET /api/workspaces/:workspaceId/search`

동적 응답은 `no-store`이며 API 입력은 Zod로 검증한다.

## Schema와 rollback

- `AriStoreData.version`: 2 → 3
- migration 전 `ari.v<source>.pre-migration.<timestamp>.bak`을 생성한다.
- 손상 데이터와 알 수 없는 version은 fail closed하며 원본을 덮어쓰지 않는다.
- rollback은 Ari를 중지하고 AC-01 코드를 이전 기준선으로 되돌린 뒤 migration backup을 `ari.json`으로 복원한다. 실제 사용자 `data/ari.json`으로 test/migration을 수행하지 않았고 모든 test는 임시 디렉터리를 사용했다.

## 검증 결과

- `npm run check`: 통과
  - secret scan 통과
  - typecheck 통과
  - lint 통과
  - unit: 10 files, 67 tests 통과
  - production build 통과
- `npm run test:e2e`: 33 통과, viewport/중복 mutation을 피하기 위한 30개 의도적 skip
- 접근성: baseline 및 파일 inspector의 serious/critical Axe violation 0
- responsive: 360×800, 768×1024, 1440×900 통과
- standalone bundle 검사: `.env.local`, `ari.json`, `data/`, `storage/`, `src/`, `docs/`, `tests/`, `scripts/` leak candidate 0

Next/Turbopack은 동적 linked-folder filesystem 접근 자체에 대해 NFT 추적 경고를 계속 표시한다. `outputFileTracingExcludes`로 runtime data, workspace, source, test, docs와 환경파일을 standalone bundle에서 제외했고 사후 검사에서 leak candidate가 없음을 확인했다. 경고는 AC-02에서 filesystem adapter를 별도 Agent Host RPC로 옮길 때 제거 대상이다.

후속 AC-10G-12 보강에서는 전체 AriRuntime을 Next instrumentation bundle에 넣지 않고 custom
server의 loopback startup self-probe로 초기화하도록 전환했다. 이에 따라 browser 요청 0 시작
의미와 fail-closed startup을 유지하면서 production build의 NFT whole-project 경고를 제거했다.

## Provider/runtime와 사용량

- E2E는 외부 상태를 변경하지 않는 Demo 모드와 격리 fixture를 사용했다.
- 실제 PC의 Codex/Gemini/Claude Code/Antigravity 로그인/availability는 사용자가 Settings에서 `연결 점검`을 실행할 때 개별 probe된다. 이번 최종 gate에서는 실제 CLI 로그인이나 외부 provider 호출을 수행하지 않았다.
- Usage는 `provider_reported`, `cli_reported`, `estimated`, `unavailable` provenance를 기록한다. 출처가 없는 기존 기록과 telemetry 미제공 호출은 0이 아니라 `측정 불가`로 표시한다.
- 이 구현 작업을 수행한 Codex Agent/Model별 token telemetry는 실행 환경에서 제공되지 않아 **측정 불가**다. 추정값을 만들지 않았다.

## 다음 단계

AC-02를 시작할 수 있는 코드/acceptance gate는 충족했지만 자동으로 시작하지 않는다. 다음 단계에서는 별도 Agent Host, SQLite WAL, sole-writer lease, durable queue/outbox, idempotency와 JSON→SQLite dry-run/rollback을 먼저 구현해야 한다.
