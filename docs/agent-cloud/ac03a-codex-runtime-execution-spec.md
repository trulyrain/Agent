# AC-03A Host-owned Codex JSONL Runtime 실행 규격

상태: **구현 진행 중 — 안전한 fake-runtime vertical slice와 전체 회귀 게이트 통과; 실제 Codex 실행 미연결**

이 문서는 검증된 Provider/Agent Settings compatibility 기준선 다음에 구현할 AC-03의 첫 vertical slice를 정의한다. 목표는 Codex CLI 실행 수명을 Next.js request에서 분리해 Ari Agent Host가 소유하고, 브라우저 새로고침 뒤에도 같은 실행의 상태와 출력을 다시 읽을 수 있게 하는 것이다.

이 단계는 AC-03 전체 완료가 아니다. PTY, xterm.js, 브라우저 내 대화형 로그인, Gemini CLI·Claude Code·Antigravity parity와 Windows Job Object 기반 orphan 0 검증은 후속 묶음이다.

## 현재 구현 증거

2026-07-17 기준으로 다음 안전 기반이 구현되었다.

- Agent Host protocol/schema v2와 v1→v2 migration
- v1→v2 적용 전 동기 SQLite backup과 checksum/integrity 검증
- 안전한 immutable RuntimeSession provenance, `read-only` sandbox 고정
- start transaction의 interrupt-policy queue job·outbox·idempotency와 terminal session/job 원자 전이
- opaque idempotency key 검증·DB hash 저장과 Host lease fence를 제외한 immutable start replay hash
- owner/lease epoch/generation fence와 strict state transition
- lease 상실 시 active handle 취소 확인 후 재획득, 재시작 시 active session `interrupted`, 관련 job `failed`, 자동 재queue 0
- SHA-256/UTF-8 길이/sequence/generation을 검증하는 framed append log
- append `fsync`, 세션별 64 MiB/20,000 frame 기본 상한, durable checkpoint 대조
- torn tail 복구, 완전한 frame/log 유실·교체 탐지, cursor/generation gap 응답, bounded page
- split/malformed Codex JSONL의 allowlist parser와 Host-local redaction
- Codex `turn.failed` 우선 판정과 cancel reject/not-confirmed의 명시적 terminal failure
- disabled-by-default production supervisor와 prompt 없는 fake supervisor
- `runtime.session.start/get/output/cancel` Host RPC
- typed Gateway helper와 public read/output/cancel Web route; public start route 없음
- Web cancel의 loopback same-origin 및 현재 Agent 승인 정책 재검증
- Browser output에서 Host 내부 `stderr` frame 비공개

현재 검증 결과:

- `npm run check`: secret scan, typecheck, Agent Host build, ESLint, Vitest **29 files / 187 tests**, Next production build, Gateway restart test 통과
- AC-03A 집중 회귀: **7 files / 65 tests** 통과
- Playwright: **59 passed / 40 configured skips / 0 failed**
- Gateway restart: Host PID·identity·lease epoch 유지와 durable event 복구 통과
- 실제 Provider/CLI/model 호출: **0회**

현재 production Host에는 실제 Codex process supervisor를 주입하지 않는다. 따라서 start RPC는 DB mutation 전에 `503 runtime_unavailable`로 실패하며 legacy Next.js Codex adapter로 조용히 fallback하지 않는다. raw prompt의 인증된 메모리 전용 ingress와 hash/byte binding, prompt·credential echo redaction lifecycle, Registry/workspace control-plane snapshot, 실제 process-tree 종료, slow-client/parallel load, message/Usage reconciliation, inspector와 실제 Codex canary가 끝나기 전에는 AC-03A 완료로 표시하지 않는다.

## 1. 시작 전 게이트

다음 조건을 모두 만족한 Provider Settings commit/tag에서 별도 AC-03A 작업을 시작한다.

- `npm run check` 성공
- 전체 Playwright E2E 실패 0
- Provider credential 원문 누출 0
- 등록 Provider/모델 10회 혼합 dispatch와 restart persistence conformance 성공
- 실제 사용자 Registry와 workspace를 사용하지 않는 rollback rehearsal
- AC-03A에서 도입할 native 또는 runtime dependency의 목적·설치 script·배포 영향을 별도 승인

기준선이 dirty worktree인 상태에서는 Agent Host protocol/schema를 변경하지 않는다.

## 2. 현재 경계

현재 Agent Host는 authenticated loopback RPC, SQLite WAL, scheduler lease, durable command, queue, outbox와 migration을 소유하지만 queue job을 실제 process로 실행하는 supervisor는 없다.

현재 Codex adapter는 Next.js 프로세스 안에서 매 요청마다 `codex exec`를 시작한다.

- prompt가 argv에 포함된다.
- `--ephemeral` 실행이라 resume 가능한 session이 아니다.
- stdout을 메모리에 모은 뒤 종료 시 파싱한다.
- 출력 sequence/cursor/checkpoint와 warm attach가 없다.
- cancel은 process tree 전체 종료를 보장하지 않는다.

AC-03A 전환 뒤에는 Host를 사용할 수 없는 상태에서 legacy in-process Codex로 조용히 fallback하지 않는다. UI와 API가 Host 장애를 명시적으로 표시해야 한다.

## 3. 범위와 비목표

### 구현 범위

- Agent Host가 소유하는 비대화형 Codex JSONL process
- prompt의 stdin 전달
- stable runtime session ID와 immutable execution provenance
- queued/running/completed/failed/cancelling/cancelled/interrupted 상태
- sequence 기반 redacted output 조회와 refresh 후 재연결
- 기계 판독 가능한 최종 message와 usage 저장
- idempotent start와 exactly-once Web message reconciliation
- Host 재시작 시 active session을 `interrupted`로 정규화하고 자동 재실행하지 않음

### 비목표

- 임의 shell command를 브라우저가 전송하는 API
- interactive terminal 입력과 CLI 로그인
- PTY resize·full-screen terminal·pane tree
- Host 재시작 후 OS process resume라고 오표시
- Gemini CLI·Claude Code·Antigravity runtime
- workspace write, Git worktree, Forge write

## 4. 상태 계약

```text
queued → starting → running → completed
                    ├───────→ failed
                    └→ cancelling → cancelled

Host 재시작:
queued | starting | running | cancelling → interrupted
```

- terminal 상태는 단방향이며 이전 generation이나 lease epoch의 완료 이벤트가 현재 session을 변경할 수 없다.
- `completed`, `failed`, `cancelled`, `interrupted`는 terminal 상태다.
- `interrupted` session은 사용자가 새 attempt를 명시적으로 만들기 전까지 재실행하지 않는다.
- cancel은 현재 Host와 generation이 소유한 process에만 적용한다.

## 5. RPC protocol v2

Agent Host protocol을 v2로 올리고 다음 method를 추가한다.

- `runtime.session.start`
- `runtime.session.get`
- `runtime.session.output`
- `runtime.session.cancel`

`runtime.session.start`만 idempotency key가 필수다. 동일 key와 동일 payload는 같은 session을 반환하고, payload hash가 다르면 `409`로 거절한다.

start request에는 다음 non-secret provenance만 포함한다.

- Project, Thread, Run, Task, Attempt, AgentSession ID
- RuntimeProfile, ModelProfile ID와 revision
- requested/resolved model과 reasoning
- workspace binding ID
- permission policy와 scheduler epoch
- prompt hash와 byte count

prompt 원문, absolute path, executable path, environment, credential은 RPC payload·DB·outbox·browser 응답에 넣지 않는다. prompt와 canonical workspace는 검증부터 stdin write가 끝날 때까지만 Host 메모리에 둔다.

## 6. SQLite schema v2

`runtime_sessions`를 추가한다.

- stable `session_id`
- state, generation, owner Host ID, scheduler epoch
- Project/Thread/Run/Task/Attempt/AgentSession reference
- Runtime/Model ID와 revision
- requested/resolved model·reasoning
- PID, started/completed/cancelled/interrupted timestamp
- exit code, sanitized failure code/detail
- last output sequence와 checkpoint
- sanitized final response와 Provider/CLI reported usage

runtime start queue에는 session ID와 safe provenance만 넣는다. prompt를 queue payload에 넣지 않는다. process 실행 job은 recovery policy를 `interrupt`로 두어 lease 만료나 Host 재시작 시 자동 재spawn하지 않는다.

schema migration은 v1→v2 backup, checksum, round-trip, unknown version fail-closed와 rollback test를 포함한다.

## 7. 출력과 transcript

원시 JSONL output은 SQLite row로 무제한 적재하지 않는다. Agent Host runtime directory의 framed append log가 다음 필드를 가진다.

- session ID, generation, monotonically increasing sequence
- frame kind: `status`, `stdout`, `stderr`, `message`, `usage`, `terminal`
- payload byte length와 hash
- redacted payload

reader는 torn tail을 무시하고 마지막 정상 frame까지만 반환한다. cursor gap이나 generation mismatch면 authoritative session snapshot을 다시 요청한다. browser 응답은 bounded page와 `nextSequence`를 제공한다.

## 8. Codex process policy

첫 adapter는 `codex exec --json`을 server-approved argv template으로만 실행한다.

- `shell: false`
- executable allowlist와 Windows shim 검증
- canonical workspace가 등록 workspace root 안인지 realpath와 symlink/junction 경계 검증
- read-only sandbox
- model과 reasoning은 Registry snapshot에서만 선택
- prompt는 stdin
- child environment allowlist
- stdout/stderr bounded streaming과 중앙 redaction
- timeout/cancel에서 process tree 종료 확인

`--ephemeral`을 사용하는 동안 UI에는 “재개 가능한 Codex 대화”가 아니라 “재연결 가능한 Ari 실행 기록”으로 표시한다.

## 9. Web Gateway 계약

새 runtime session 시작은 기존 message dispatch 내부에서만 가능하다. 브라우저가 임의 executable, argv, cwd 또는 environment를 지정하는 public start API는 만들지 않는다.

브라우저에는 다음 read/cancel surface만 제공한다.

- `GET /api/runtime-sessions/:id`
- `GET /api/runtime-sessions/:id/output?generation=&afterSequence=&limit=`
- `POST /api/runtime-sessions/:id/cancel`

cancel은 loopback same-origin과 현재 사용자 approval policy를 다시 검사한다. 응답에는 prompt 원문, absolute path, command, environment와 credential reference를 포함하지 않는다.

## 10. 구현 순서

1. protocol/schema v2와 migration·rollback test
2. RuntimeSession DB state/outbox/idempotency
3. framed log writer/reader와 split/malformed JSONL parser
4. process policy와 fake Codex supervisor
5. lease owner scheduler와 cancel/timeout/recovery
6. Agent Host RPC와 Gateway client
7. Host-backed Codex Provider adapter
8. message pending→session→assistant/usage exactly-once reconciliation
9. runtime status/output/cancel API와 오른쪽 inspector
10. 격리 실제 Codex read-only canary

각 단계의 테스트가 실패하면 다음 단계 완료를 주장하지 않는다.

## 11. 수용 기준

- start command 10회 replay에서 session/job/process spawn 각각 1회
- DB transition/outbox 사이 crash에도 event 유실·중복 0
- prompt canary가 argv, DB, outbox, log, browser payload에 0건
- 두 fake Codex session을 서로 다른 workspace에서 병렬 실행
- Gateway 재생성·browser refresh 뒤 동일 PID/generation에 warm attach하고 output sequence 누락 0
- Host 재시작 뒤 active session은 `interrupted/history-only`, 자동 spawn 0
- timeout/cancel 뒤 현재 session의 process tree와 handle orphan 0
- slow output client가 다른 session·heartbeat·scheduler를 막지 않음
- assistant message와 Usage가 같은 runtime session에 exactly once 연결
- 실제 Codex canary가 requested/resolved Runtime/model/reasoning과 일치

이 기준을 통과해도 AC-03A 완료일 뿐이다. 모든 활성 CLI, PTY, interactive login, terminal UI와 process-tree parity가 끝나기 전에는 AC-03 완료로 표시하지 않는다.
