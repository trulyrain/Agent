# Ari Registry와 Workspace 전환 규격

상태: **다음 구현 단계 실행 규격**  
작성일: 2026-07-16  
적용 전제: Terra Phase 1 acceptance와 기준선 commit/tag 완료 후 전용 branch에서 시작

## 1. 목표

첫 전환 묶음은 사용자가 요청한 두 기능을 하나의 안전한 서버 경계로 제공한다.

1. Settings에서 Local LLM, Codex, Gemini, Antigravity, Claude/Claude Code와 향후 runtime을 등록·수정·비활성화하고 연결을 시험한다.
2. 각 Agent Definition에 역할, 모델 선택 정책, runtime, reasoning, 권한, workspace 접근 범위를 배정한다.
3. Project에 서버 PC의 관리 workspace 또는 사용자가 선택한 로컬 폴더를 연결한다.
4. 연결된 경로의 파일을 Web 파일 브라우저에서 탐색하고 지원 형식은 오른쪽 tab preview로 연다.

이 단계에서 브라우저는 endpoint, command, secret, 절대경로를 임의로 실행하지 않는다. 모든 탐지와 파일 접근은 서버가 검증한다.

## 2. 객체 경계

| 객체 | 책임 | 예시 |
|---|---|---|
| `ProviderConnection` | HTTP/API 접속, 인증 참조, origin/network 정책 | 사내 OpenAI-compatible, OpenAI API, Gemini API, Anthropic API |
| `ModelProfile` | provider의 실제 model ID와 capability | local model, Gemini model, Claude model |
| `RuntimeProfile` | 서버에서 실행되는 CLI/SDK/process와 탐지 상태 | Codex CLI, Gemini CLI, Claude Code, Antigravity, generic CLI |
| `AgentDefinition` | 역할·instructions·도구·모델/runtime 정책 | Main, Researcher, Coder, Verifier |
| `WorkspaceBinding` | Project가 접근 가능한 canonical root | managed workspace, linked folder, Git worktree |
| `AgentSession` | 특정 Run에서 resolve된 실행 instance | Agent version + runtime + model + workspace lease |

`Codex`, `Gemini CLI`, `Claude Code`, `Antigravity`는 기본적으로 `RuntimeProfile`이다. 해당 CLI 내부에서 고를 수 있는 model은 안정적인 기계 판독 catalog가 있을 때만 `ModelProfile`로 자동 발견한다. 없으면 관리자가 model ID를 명시하고 server probe를 통과시켜야 한다.

## 3. Registry 데이터 계약

모든 registry 객체는 `schemaVersion`, `id`, `displayName`, `enabled`, `createdAt`, `updatedAt`을 가진다. 변경 시 in-place 덮어쓰기 대신 revision과 audit event를 남긴다.

### ProviderConnection

```text
kind: openai-compatible | openai-api | gemini-api | anthropic-api
baseUrl: server-validated URL
secretRef: OS secret store reference | env reference
networkPolicy: local-only | fixed-origin | allowlisted
discovery: endpoint | configured | unavailable
health: unknown | ready | degraded | unavailable
```

- raw secret은 `ari.json`, browser response, 로그에 저장하지 않는다.
- 초기 Windows 구현은 환경변수 참조를 지원하고, 편집 가능한 credential은 Windows Credential Manager/DPAPI-backed store가 준비된 뒤 set-only API로 추가한다.
- local provider URL은 loopback 또는 관리자가 고정한 origin만 허용하고 redirect를 거부한다.

### ModelProfile

```text
providerConnectionId
modelId
capabilities: chat | json | tools | vision | streaming
reasoningEfforts: none | low | medium | high | xhigh
contextWindow: reported | configured | unknown
availability: discovered | configured | verified | unavailable
usageSource: provider_reported | cli_reported | estimated | unavailable
```

`reasoningEfforts`는 model별 허용 목록이다. UI는 지원하지 않는 강도를 표시하지 않고, API도 dispatch 전에 거부한다.

### RuntimeProfile

```text
kind: codex-cli | gemini-cli | claude-code-cli | antigravity-cli | generic-cli
commandRef: server-side command template identifier
versionProbe / availabilityProbe
supportedRoles / capabilities
workspaceMode: none | scoped-folder | git-worktree
inputProtocol: argv | stdin | jsonl | pty
outputProtocol: text | json | jsonl | pty
```

임의 command 문자열을 browser에서 그대로 저장하거나 실행하지 않는다. custom command는 실행 파일 canonical path, 고정 argv template, 허용 placeholder를 서버에서 검증하고 command line에 secret을 넣지 않는다.

### AgentDefinition

```text
roles: main | planner | researcher | coder | verifier | synthesizer | custom
instructionsRef + instructionsHash
runtimeSelector
modelSelector + fallbackPolicy
defaultReasoning
toolAllowlist
permissionPolicyId
workspaceAccess: read | write | git-worktree
budget / concurrency / timeout / retry
```

Agent 수정은 새 version을 만들고 기존 Run의 `ExecutionSnapshot`은 변경하지 않는다.

## 4. Settings UX

Settings modal에 다음 탭을 둔다.

### Providers

- 연결 추가, 이름 변경, 활성/비활성, 삭제
- endpoint와 인증 구성 여부 표시
- `연결 테스트` 결과: DNS/TLS/origin/auth/model discovery를 단계별로 표시
- raw credential은 재표시하지 않음

### Models

- provider별 3단 tree: Provider -> Model -> reasoning/capability
- `서버에서 다시 검색`, 수동 model ID 추가, enable/disable
- source badge: `자동 발견`, `수동 등록`, `검증됨`, `사용 불가`
- 마지막 probe 시각과 실패 원인

### Runtimes

- Codex, Gemini CLI, Claude Code, Antigravity, custom CLI 탐지
- executable path, version, login 상태, 지원 protocol/capability
- 사용자 override command는 고급 설정에서만 제공하고 server validation 필수

### Agents

- Agent 생성/복제/version/disable
- 역할, instructions, runtime/model selector, reasoning, 권한, workspace, 예산 배정
- `테스트 실행`은 격리된 임시 workspace와 제한 권한으로 수행

### Workspaces

- 관리 workspace root 상태와 사용량
- Project별 연결 폴더, repository/worktree, read/write policy
- 경로 변경 전 canonical path, 존재 여부, 충돌, symlink/junction 검사

목록 API는 하나의 provider/runtime 실패 때문에 전체가 실패하지 않는 partial-health 응답을 사용한다.

## 5. 서버 workspace 모델

기본 관리 root는 환경변수 또는 서버 설정으로 정하며 source tree와 분리한다.

```text
ARI_WORKSPACE_ROOT/
  projects/<projectId>/
    files/
    artifacts/
    runs/<runId>/
    worktrees/<attemptId>/
  cache/
  trash/
```

- UI의 Project 이름을 디렉터리명이나 권한 판단에 사용하지 않고 stable ID를 사용한다.
- `managed` binding은 Ari가 생성·보관·trash할 수 있다.
- `linked-folder` binding은 외부 사용자 폴더를 가리키며 기본 read-only다. 삭제는 연결 해제만 수행한다.
- `git-worktree` binding은 provenance와 lease가 확인된 attempt만 수정·정리한다.
- 실제 content는 workspace에 두고 `AriJsonStore`/향후 SQLite에는 metadata와 content hash/reference만 둔다.

## 6. 파일 API

첫 slice는 read-only다.

```text
GET /api/workspaces
POST /api/projects/:projectId/workspace-bindings
GET /api/workspaces/:workspaceId/tree?path=<relative>&cursor=<cursor>
GET /api/workspaces/:workspaceId/files/metadata?path=<relative>
GET /api/workspaces/:workspaceId/files/content?path=<relative>
GET /api/workspaces/:workspaceId/files/preview?path=<relative>
GET /api/workspaces/:workspaceId/search?q=<query>&path=<relative>
```

모든 요청은 `workspaceId + relativePath`만 받는다. 서버는 다음 순서로 검증한다.

1. Project와 workspace binding 소유권
2. 상대경로 문법, NUL/ADS/device path/UNC 거부
3. root와 candidate의 canonical/real path 계산
4. symlink/junction 최종 대상이 root 내부인지 확인
5. 파일 종류, 크기, MIME/extension allowlist
6. read 권한과 audit policy

텍스트는 preview byte limit과 UTF-8 검증을 적용한다. 이미지와 PDF는 allowlisted MIME만 base64/stream preview를 제공한다. 실행 파일, archive, unknown binary는 metadata와 다운로드 승인만 제공한다. 첫 slice에서 browser를 통한 rename/write/delete/upload는 disabled 상태와 다음 단계 이유를 표시한다.

## 7. 파일 브라우저 UX

- Project header의 Files control로 오른쪽 확장 패널을 연다.
- tree는 lazy load, 폴더별 독립 collapse, keyboard navigation, loading/error/empty 상태를 제공한다.
- 파일 선택 시 지원 형식은 `preview tab`으로 열고 여러 tab을 유지·재정렬·닫을 수 있다.
- Markdown은 rendered/source, JSON은 tree/source, image/PDF/text/code는 안전한 viewer를 사용한다.
- 다운로드는 선택한 파일명, 크기, workspace를 확인한 뒤 수행한다.
- tree refresh와 watcher는 선택 사항이며 watcher 장애가 Chat을 중단시키지 않는다.
- 360px에서는 panel overlay 하나만 열고, 768px/desktop에서는 resize 가능한 inspector로 동작한다.

## 8. API 오류와 상태

| 상태 | HTTP | 의미 |
|---|---:|---|
| 잘못된 schema/path | 400 | Zod/path 문법 실패 |
| binding 없음 | 404 | resource 존재를 과도하게 누설하지 않음 |
| capability/권한 부족 | 403 | policy가 명시적으로 거부 |
| active Run 충돌 | 409 | binding 변경/해제 불가 |
| 파일이 너무 큼 | 413 | preview/download limit |
| provider/runtime timeout | 504 또는 partial health | 전체 catalog는 가능한 항목 반환 |

오류에는 secret, 절대경로, command argv 전체를 넣지 않는다. 사용자 UI에는 안전한 display path와 correlation ID를 제공한다.

## 9. 호환 migration

1. 기존 환경변수 기반 provider를 `managedBy=environment` registry seed로 읽는다.
2. 기존 model 선택값을 model ID 기준으로 연결하고 찾지 못하면 disabled placeholder로 보존한다.
3. 기존 Codex/Antigravity adapter는 compatibility runtime으로 감싼다.
4. 기존 Project는 workspace binding이 없는 정상 상태로 migration한다.
5. 사용자가 처음 Files를 열 때만 managed workspace 생성 제안을 보여 준다.
6. migration은 원본 backup, version gate, round-trip/restart test, rollback을 제공한다.

환경변수 관리 객체는 Settings에서 상태 확인과 disable은 가능하지만 secret이나 immutable endpoint를 덮어쓰지 않는다. UI override는 별도 user-managed object를 생성한다.

## 10. 구현 순서

1. `AC-01A`: 순수 schema, registry store, migration, redaction, conformance tests
2. `AC-01B`: Settings Providers/Models/Runtimes/Agents CRUD와 partial-health probe
3. `AC-01C`: `WorkspaceBinding` metadata, managed root bootstrap, read-only tree/content/preview API
4. `AC-01D`: 파일 브라우저와 preview tabs, responsive/accessibility E2E
5. `AC-02`: Agent Host로 probe와 file service 이동, SQLite migration
6. `AC-03+`: PTY Agent session, write approval, worktree, orchestration

AC-01C의 bootstrap file service는 서버 내부 `WorkspaceBackend` interface 뒤에 두고, browser나 React component가 filesystem API를 직접 호출하지 않는다. AC-02에서 같은 contract를 Agent Host RPC로 교체한다.

## 11. 활성화 조건

현재 저장소의 상위 실행 지침이 Terra Phase 1에서 파일/Connector 계층 도입을 금지하므로 이 문서는 그 제한을 몰래 우회하지 않는다. 실제 production code를 시작하려면 다음이 필요하다.

1. Terra Phase 1 final gate와 baseline commit/tag
2. `AGENTS.md`의 현재 임무를 Agent Cloud `AC-01A`로 명시적으로 전환
3. 전용 branch와 schema backup/rollback 확인
4. secret store 선택과 workspace root 확인

이 네 조건 전에는 이 문서와 PoC만 준비하며 Phase 1 production code에 파일 계층을 섞지 않는다.
