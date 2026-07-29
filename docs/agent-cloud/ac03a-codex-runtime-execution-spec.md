# AC-03A Host-owned Codex JSONL Runtime 실행 규격

상태: **완료 — 실제 Host/Broker/Store canary와 cancel/Host-crash/Broker-crash orphan-0 감사 통과**

이 문서는 검증된 Provider/Agent Settings compatibility 기준선 다음에 구현할 AC-03의 첫 vertical slice를 정의한다. 목표는 Codex CLI 실행 수명을 Next.js request에서 분리해 Ari Agent Host가 소유하고, 브라우저 새로고침 뒤에도 같은 실행의 상태와 출력을 다시 읽을 수 있게 하는 것이다.

이 단계는 AC-03 전체 완료가 아니다. Windows Job Object 기반 orphan 0와
immutable verify→spawn closure는 AC-03A production/canary 전 P0다. PTY,
xterm.js, 브라우저 내 대화형 로그인, Gemini CLI·Claude Code·Antigravity
parity는 후속 AC-03 묶음이다.

## 현재 구현 증거

2026-07-23 기준으로 다음 안전 기반이 구현되었다.

- Agent Host protocol v3, SQLite schema v5. 기존 v1→v2→v3→v4 cross-store
  migration과 분리된 명시적 offline v4→v5 migration
- 각 schema migration 적용 전 동기 SQLite backup과 checksum/integrity 검증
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
- session/hash/UTF-8 byte count를 정확히 결합하고 문자열 stage를 거절하며 호출자 소유 `Uint8Array`를 별도 복사한 뒤 consume/discard/expiry에서 내부 Buffer를 zeroize하는 메모리 전용 prompt broker
- generation·Runtime/Model revision·workspace binding·permission policy·sandbox를 정확히 결합하고 발급/소비 시 realpath 경계를 재검증하며 canonical `<workspace-root>/projects/<projectId>`와 정확히 일치하는 경로만 허용하는 단일 소비 launch ticket
- `codex exec --json` 고정 argv, stdin prompt, child environment allowlist, async output backpressure와 멱등 cancel을 구현한 Host 전용 process adapter
- spawn/stdin/output/cancel 실패를 prompt·환경·경로 원문 없이 정규화하고, 종료 확인 실패를 성공으로 숨기지 않는 fail-closed 경계
- `runtime.session.start/get/output/cancel` Host RPC
- runtime terminal event의 호환 조회용 `runtime.outbox.listTerminal` RPC와 typed Gateway client
- `resultConsumer`가 고정된 전용 terminal delivery ledger와
  `runtime.terminal.claimDue/ack/defer/consumerStatus` RPC
- pending user/assistant pair를 한 Ari JSON mutation으로 생성하고 `responseId` 및 `(runtimeSessionId, generation)` replay를 검증하는 additive `runtimeChat.schemaVersion: 1` 계약
- Host terminal event 뒤 authoritative session snapshot을 재조회하고 provenance·generation·aggregate version을 대조한 다음 assistant message와 Usage attempt를 한 mutation에서 exactly once 확정하는 reconciler
- Store commit 뒤에만 outbox를 ack하고, ack 직전 crash/retry에서도 message·Usage 중복을 만들지 않는 replay 계약
- success/failure/cancel/interrupted 모두 Usage attempt 1건을 남기며, CLI telemetry가 없거나 불완전하면 token/cost 숫자를 저장하지 않고 `source=unavailable`로 합산에서 제외하는 계약
- 일반 Provider Usage 신규 write도 `unavailable/reported/estimated` 구분형 타입, 허용 필드 whitelist와 Store validator를 통과하며, 호출자 `id/createdAt` 덮어쓰기나 prompt/credential 유사 임의 필드를 저장하지 않고 estimate는 method/confidence를 함께 저장·집계하는 계약
- Host-bound pending 응답을 Gateway 재시작 시 임의 실패로 바꾸지 않고, cancel은 Host RPC에 전달한 뒤 Host terminal outbox가 최종 상태를 결정하는 경계
- Legacy/Runtime 모두 thread당 active assistant 하나를 Store mutation에서 claim하고, Legacy terminal 전환은 pending 상태·message ID·response ID CAS로 완료/취소 경합을 차단하며 cancel 직전에는 하나의 Store snapshot으로 현재 Agent 정책과 전체 실행 provenance를 검증하고 Host 응답 뒤에는 immutable provenance를 다시 검증하는 경계
- Runtime binding, server workspace 경로와 policy/prompt hash를 positive-whitelist Project/Thread/Message/Run/Runtime public DTO 및 Project export에서 제거하고, active response와 forged execution snapshot export/import를 fail-closed 처리하는 portable-history 경계
- 기존 Work AgentSession v1을 그대로 읽으면서 Chat 전용 strict AgentSession v2에 current/execution Project, Agent family/definition, Runtime/Model/Workspace revision과 safe canonical permission snapshot/hash를 고정하는 additive Registry 계약
- 첫 Chat AgentSession v2 write 직전에 기존 v3 원문을 `pre-chat-agent-session-v2` compatibility backup으로 보존하고 backup 실패 시 새 write를 중단하는 구 binary rollback 경계
- Store가 현재 활성 Main Agent, ready Codex Runtime, verified Chat model, read-only workspace와 reasoning을 재검증하고 AgentSession·user/assistant pair·authorized binding v2를 한 mutation에서 생성하는 production 준비 경계
- Host start protocol이 새 session을 generation 1로 생성하는 현재 계약에 맞춰 caller-selected generation을 거부하는 경계
- 첫 Host Runtime slice는 canonical managed workspace만 허용하며 Registry binding이 write-capable이어도 Agent policy와 Codex sandbox를 read-only로 강제하고 linked-folder·git-worktree 실행은 비활성화하는 경계
- 일반 Chat 저장 한도와 별도로 Host input broker의 현재 상한인 1 MiB를 authorized Runtime prompt preflight에 적용하는 경계
- Gateway가 canonical managed workspace를 다시 확인한 뒤에만 일회성 private claim으로 절대 경로를 인출하며, claim의 JSON·inspect·spread에는 경로가 나타나지 않는 server-only resolver
- full Runtime start provenance, generation 1, Agent/Workspace revision, response ID, prompt hash·UTF-8 byte count와 canonical workspace를 하나의 metadata hash로 결합하는 bounded memory-only stage coordinator
- prompt와 workspace ticket을 같은 session lock에서 준비하고 exact retry만 replay하며 drift·expiry·capacity·부분 stage 실패를 fail-closed로 정리하는 prepare/consume/discard 계약
- bearer 인증을 body 수신 전에 검사하고 exact Content-Length, 1 MiB prompt/16 KiB metadata 상한, 10초 수신 제한을 적용하는 Host 전용 binary stage endpoint
- binary envelope와 decoded body를 모든 성공·실패 경로에서 zeroize하고 prompt·절대 경로를 응답, RPC, SQLite, outbox에 넣지 않는 private ingress
- stage receipt의 ID/revision/hash/count/path hash를 요청 snapshot과 다시 대조하고, 안전한 receipt만으로 미소비 stage를 폐기하는 typed Gateway client
- Host service가 신규 `runtime.session.start` 전에 exact in-memory stage를 요구하고 Host 재시작 뒤 durable session의 exact idempotent replay만 예외로 허용하는 authorization 경계
- process supervisor와 stage endpoint가 반드시 같은 coordinator 인스턴스를 소유하도록 구성 불일치를 시작 전에 거부하는 경계
- Store prepare, canonical managed workspace claim, authenticated Host stage와 start를 순서대로 묶고 동일 response의 동시 호출을 single-flight로 제한하는 server-only dispatch foundation
- Store가 반환한 binding을 검증 후 복제·동결하고 deterministic session/idempotency key를 사용하며, Host stage 호출 전 확정된 실패에만 exact rollback을 허용하는 경계
- stage/start 응답 유실·timeout·connection reset 이후 Store pair를 보존하고 exact durable Host session probe 또는 후속 reconciliation으로만 수락 여부를 판정하는 ambiguity fence
- 동일 response/session 재전송의 exact replay, Host 소유권 시작 전 확정 실패에만 허용되는 exact rollback, terminal assistant·Usage·AgentSession lifecycle의 exactly-once 전이
- system AgentDefinition이 in-place revision을 올려도 저장된 non-secret policy snapshot/hash로 terminal 검증을 재현하고, cancel에서는 원 실행 Project와 현재 Thread 소유권 및 현재 Agent family 정책을 함께 확인하는 경계
- 완료 대화를 다른 Project로 옮겨도 원 실행 Project를 보존하고, 해당 이력이 남아 있는 동안 원 실행 Project 삭제를 거부해 execution/workspace provenance 고아화를 막는 경계
- typed Gateway helper와 public read/output/cancel Web route; public start route 없음
- Web cancel의 loopback same-origin 및 현재 Agent 승인 정책 재검증
- Browser output에서 Host 내부 `stderr` frame 비공개

현재 작업 트리의 직접 검증 결과:

- 설치된 restricted-service Broker SHA-256
  `BA2B1FA71EB1328E705A7D8DC569FCE62739C8C2749A4A6C708921FC1CC1D25E`와
  hash-addressed N-API addon
  `764f4427168c9263b79361e173c1dff6cddb79592bc5f770634f98c3aecd8d23`의
  protected ACL, ABI, restricted service SID/DACL, remote-client rejection,
  authenticated Host SID/PID/creation-time probe를 실제 PC에서 재검증했다.
- Broker user-token launch/data channel과 exact controller binding을 실제 Codex로
  검증했다. Host는 prompt를 stdin으로만 전달하고 JSONL terminal 뒤 exact
  `runtime-exit-ack`를 보내며 Broker는 ACK가 없거나 binding/controller ID가
  다르면 성공 정산을 허용하지 않는다.
- 실제 Agent Host canary는 `gpt-5.6-terra` read-only 실행을 `completed`,
  controller `empty`, terminal delivery claim 1건으로 수렴했다. 측정 usage는
  input 12,226 / cached input 12,032 / output 11이다.
- 실제 Store 정산 canary는 pending → Host terminal → assistant completed +
  Usage 1건 → terminal ack 1건을 검증했다. 독립 실행의 측정 usage는
  input 12,506 / output 11이다.
- 실제 Codex cancel은 Broker cancellation receipt 뒤 exact root orphan 0,
  실제 Host 강제 종료는 channel loss 뒤 exact root orphan 0과 service 생존을
  확인했다. synthetic lifecycle과 Host-exit 감사도 새 설치본에서 재통과했다.
- controller journal은 Windows FILETIME을 canonical uint64 decimal로 검증하고,
  `terminating` retry에서 stale CAS를 반복하지 않으며 terminal outbox에 정확한
  exit code를 포함한다.
- schema-upgrade 13 files/182 tests와 전체 `npm run check`가 통과했다. 전체
  Vitest는 93 files/921 tests(1 file/1 test 의도된 skip), Playwright는
  67 passed/56 viewport-specific skipped다.
- 현재 설치 hash에서 실제 Codex 실행 중 Broker를 강제 종료하고 서비스를
  재시작했다. `KILL_ON_JOB_CLOSE`, exact Runtime root orphan 0, exact Broker
  descendant orphan 0과 재시작 후 service boundary 정상 상태를 확인했다.
  이 audit의 Provider usage telemetry는 제공되지 않아 `unavailable`로 기록했고
  추정하지 않았다.

Codex process adapter, stage coordinator와 terminal consumer worker는
launcher의 `-EnableCodexRuntime` 또는 명시적
`ARI_WINDOWS_RUNTIME_LAUNCH=1`에서만 주입된다. 개인 비서의 표준 package
command인 `npm run dev:agent-cloud`는 이 switch와 로컬 Git worktree switch를
명시적으로 전달한다. launcher를 switch 없이 직접 실행하면 계속 fail closed한다.
브라우저가 private stage를 직접 시작하는 public API와 legacy Provider로의 silent
fallback은 없다.

다음 P0 경계와 회귀 근거를 유지한다.

- **focused 검증 통과**: pre-spawn exact binding, canonical workspace
  hash/count proof, stdout JSONL whole-line redaction, raw stderr suppression,
  `turn.completed` finality, boot-pinned identity, bounded runtime/stdin/output/
  sink/drain과 retryable process ownership
- **focused 검증 통과**: schema v3 fsync terminal envelope, v2 chained framed
  log, same-fence renew와 newer-epoch restart recovery. 정확히 빈 pre-spawn
  journal만 terminal frame 없는 envelope를 허용한다.
- **부분 검증, production 비활성**: 설치된 immutable Codex bundle의 manifest
  closure와 protected ACL은 검증했지만, 검증한 closure를 사용자 인증과 격리된
  token으로 그대로 spawn하는 atomic immutable verify→spawn/data capability는
  아직 연결하지 않았다.
- **synthetic OS 검증 통과, production 실행 미연결**:
  authenticated/restricted Windows Broker의 Job Object descendant/orphan 0,
  Host ownership timeout, Broker crash 10회와 schema-v5 durable controller
  coordinator는 각각 검증했다. 실제 Codex child token/stream transport와 live
  journal RPC 결합은 남아 있다. 상세 계약은
  [Windows Process Controller 규격](./ac03a-windows-process-controller-spec.md)을 따른다.
- **prototype 검증 통과, production P0 유지**: unnamed Job의 생성 시점 귀속,
  breakaway 차단, explicit terminate, last-handle close와 forced Broker crash 뒤
  bounded synthetic Job PID orphan 0을 10회 검증했다. authenticated channel,
  restricted principal, immutable bundle, durable journal/fence와 native transport가
  없어 production activation에는 사용하지 않는다.
- **후보 구현/focused 검증 통과, production 비활성**: Work specialist의 Registry
  선택과 server-composed prompt를 private stage에 전달하고 terminal result,
  Web Search evidence, 실측 CLI usage와 safe RuntimeSession provenance를 Task에 정산
- **focused 검증 통과**: 정책 검사 뒤 Host 호출 전에 영속화되는
  `reserved → dispatched → applied` cancel intent, post-dispatch rollback
  금지, exact accepted/terminal rejoin, current-fence replay 검증, fair cursor,
  explicit wake와 bounded self-retry
- **구현 및 전체 회귀 통과**: consumer별 durable cursor, exact
  claim/ack/defer, Store-first reconciliation, bounded background scheduling,
  deferred due timer, Host unavailable backoff와 집계 관측성. 실행환경 사용
  한도 도달 뒤 추가한 starvation/next-retry/default-off 변경은 focused gate를
  다시 실행해야 한다.
- generic outbox publish와 독립된 consumer별 exact claim/ack/defer 계약은
  [Runtime Terminal Consumer 규격](./ac03a-terminal-consumer-spec.md)을
  따른다. 이 전용 ledger와 worker gate가 닫히기 전에는 기존 reconciler를
  production scheduler에 연결하지 않는다.
- **운영 rollout 부분 구현**: v3→v4 교차-store preflight, 양쪽 maintenance
  lock 결속, hard-link/reparse 차단, 실패 rollback, strict artifact와 read-only
  `inspect`, internal durable apply, RestoreIntentV2와 append-only deactivation
  marker core가 focused gate를 통과했다. 유지보수 흔적이 있으면 exact
  `active/migration_active`만 허용하는 Host startup gate도 연결했다. 첫 실행과
  유지보수 흔적이 없는 기존 v4는 호환 경로로 유지한다. `apply/restore` CLI,
  실제 candidate/quarantine/DB swap과 Windows durable no-replace rename·directory
  fsync capability는 비활성이며 자동 migration backup은 운영 restore를
  대체하지 않는다.
- 실제 Codex canary에서 Store pending → Host terminal → assistant/Usage → outbox ack 전체 순서 검증

Chat-scoped AgentSession, canonical permission-policy snapshot/hash, authorized
Runtime binding, Store 원자 prepare/replay/rollback, private binary stage,
server-owned dispatch foundation, Work specialist 후보 adapter 및 첫 streaming confidentiality/finality 경계는
focused Node gate를 통과했다. 다만 전체 check와 production activation 증거는
아니다. foundation은 **Host stage 호출 전 확정된 실패에만** rollback하고,
stage/start의 모호한 결과는 exact Host 조회 또는 후속 reconciliation을
요구한다. Work 후보는 production controller 전까지 기본 비활성이며 Chat
message route에는 아직 연결하지 않았다.

다음 묶음은 실제 restore swap 전 durable no-replace rename과 directory fsync
capability를 별도 안전 경계로 증명하고, 별도 승인을 받은 native controller로
immutable executable closure와
Windows process-tree 종료를 증명하는 것이다. 그 뒤에만 Registry 선택과
server-composed prompt를 production dispatch에 연결하고 production/native
slow-client/parallel load, inspector와 실제 Codex canary를 순서대로 검증한다. cancel 요청은 pending
응답을 즉시 실패로 확정하지 않고 Host terminal outbox가 최종 상태를 결정한다.
이 경계가 끝나기 전에는 AC-03A 완료로 표시하지 않는다.

### 확정된 P0 prompt·output confidentiality와 finality 정책

다음 항목은 코드와 focused 회귀를 통과한 규범 계약이다. 전체 check,
failure-injection/process audit 및 production activation이 남았으므로 AC-03A
완료 증거는 아니다.

1. **pre-spawn exact binding**: Host는 child spawn 전에 prompt를 replacement decode 없이 strict UTF-8로 검증하고 정확한 prompt UTF-8 bytes의 SHA-256과 byte count를 session·generation과 대조한다. stage coordinator가 검증한 single-use canonical workspace claim에서 얻은 동일 문자열을 redaction sink와 process `cwd`에 함께 전달한다. stage receipt, launch ticket, runtime start, prompt hash/count 또는 이 workspace claim 중 하나라도 맞지 않으면 process를 만들기 전에 fail closed한다. prompt 원문과 canonical path 원문은 RPC·DB·outbox·framed log·browser payload에 포함하지 않는다.
2. **owned memory와 cleanup 한계**: Host가 직접 할당·소유하는 stdin prompt bytes와 등록 검증용 prompt 복사본은 bounded `Buffer`로 다룬다. stdin용 복사본은 write 완료 또는 실패 직후, 등록 검증용 복사본은 hash/count와 strict UTF-8 확인 직후 `finally`에서 best-effort로 `fill(0)`한다. exact output matching에 필요한 prompt/workspace JavaScript 문자열은 해당 generation의 parser와 framed log에 bounded하게 유지하고 terminal/abort dispose에서 배열을 비우고 참조를 제거한다. spawn `cwd`, parser/process API, Node 내부, pipe와 OS는 추가 복사본을 만들 수 있으므로 암호학적 완전 삭제를 증명하지 않는다. 문서·UI·로그는 “메모리에서 완전히 삭제”했다고 주장하지 않는다.
3. **stdout JSONL whole-line structured redaction**: child stdout raw chunk는 어떤 크기와 경계에서도 framed log, SQLite, outbox 또는 browser로 직접 전달하지 않는다. parser는 chunk 사이 bytes를 bounded buffer에 이어 붙이고 strict UTF-8의 완전한 JSONL 한 줄을 확보한 뒤에만 JSON parse와 schema allowlist를 적용한다. 그 구조화 값 전체에 exact prompt/workspace 값과 중앙 credential redaction을 적용한 안전한 event만 frame으로 기록한다. malformed UTF-8, oversized/unterminated line, parse/schema/redaction 실패는 원문 없이 static failure code로 종료하며 부분 raw line을 남기지 않는다.
4. **raw stderr static suppression**: 첫 production slice는 child stderr 원문을 “redacted raw text” 형태로도 저장하거나 반환하지 않는다. backpressure를 유지하며 bytes를 drain하고 최초 stderr 관측 시 `runtime_stderr_suppressed` 고정 event 하나만 만든다. stderr chunk, line, tail, exception interpolation은 framed log·SQLite·outbox·browser·export에 0건이어야 한다. Web의 stderr frame 차단은 이 Host 경계 뒤의 defense in depth다.
5. **`turn.completed` 이후 final 확정**: `item.completed`의 assistant text는 redaction을 통과한 in-memory candidate일 뿐 terminal, `final_response`, Ari assistant message 또는 Usage 정산을 확정하지 않는다. 동일 generation의 유효한 `turn.completed`가 도착하고 stdout EOF까지 parser/redaction/bounds 검사가 모두 성공한 뒤에만 candidate를 exactly once final로 확정한다. 그 전이나 trailing output에서 `turn.failed`, malformed output, bounds 초과, cancel 또는 stream abort가 발생하면 성공 final을 만들거나 message frame을 기록하지 않으며 failure가 우선한다.
6. **검증과 배포 금지선**: split-chunk prompt/path/credential canary, invalid UTF-8, oversized line, raw stderr canary, `item.completed → turn.failed`, `item.completed → turn.completed` 회귀를 포함한 focused Node gate는 통과했다. 전체 check, immutable spawn, Job Object process audit 또는 canary가 실패·미실행이면 production supervisor·message dispatch에 주입하거나 AC-03A 완료를 주장하지 않는다.

이 정책 뒤에도 executable/npm 실행 closure의 immutable verify→spawn 경계와
Windows Job Object 기반 descendant/orphan 0 및 Host crash 뒤 durable controller
proof가 별도 P0로 남는다. terminal envelope/restart recovery와 durable
cancel-intent CAS/fence는 focused 회귀를 통과했지만, 현재 boot pin과 bounded I/O,
process-local receipt는 production tree proof를 대체하지 않는다.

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

## 5. RPC protocol v3

Agent Host protocol v3는 Runtime session RPC와 consumer 전용 settlement RPC를
구분한다.

- `runtime.session.start`
- `runtime.session.get`
- `runtime.session.output`
- `runtime.session.cancel`
- `runtime.outbox.listTerminal`
- `runtime.terminal.claimDue`
- `runtime.terminal.ack`
- `runtime.terminal.defer`
- `runtime.terminal.consumerStatus`

`runtime.session.start`와 `runtime.session.cancel`에는 idempotency key가
필수다. 동일 key와 동일 payload는 같은 결과를 반환하고, payload hash가
다르면 `409`로 거절한다. terminal settlement는 generic outbox
`publishedAt`를 완료 신호로 사용하지 않고 exact consumer/event/aggregate
version/claim tuple을 검증한다.

start request에는 다음 non-secret provenance만 포함한다.

- Project, Thread, Run, Task, Attempt, AgentSession ID
- RuntimeProfile, ModelProfile ID와 revision
- requested/resolved model과 reasoning
- workspace binding ID
- permission policy와 scheduler epoch
- prompt hash와 byte count
- `resultConsumer`: production Runtime Chat은
  `ari-runtime-chat-v1`, 비소비 실행은 `none`

prompt 원문, absolute path, executable path, environment, credential은 RPC payload·DB·outbox·browser 응답에 넣지 않는다. prompt와 canonical workspace의 exact 값은 필요한 실행 수명 동안 private Host memory에만 두며, Host가 직접 소유한 prompt/redaction Buffer는 용도가 끝나는 즉시 best-effort로 zeroize한다. 이 범위를 넘어선 JavaScript/Node/OS 복사본의 완전 삭제는 보장하거나 표시하지 않는다.

## 6. SQLite schema v4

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

v3는 fsync 뒤 terminal transition 직전의 crash gap을 수습하는
`runtime_terminal_commits` envelope를 추가한다. envelope와
session/job/outbox terminal 전이는 exact payload hash와 version/fence로
결합하며, 같은 epoch의 renew와 더 새 epoch의 restart recovery 모두 자동
respawn 없이 exactly once로 수렴해야 한다.

v4는 다음을 추가한다.

- immutable `runtime_sessions.result_consumer`
- `ari-runtime-chat-v1` terminal outbox와 같은 transaction에서 생성되는
  전용 pending delivery
- consumer별 cursor, lease/nonce-hash, attempt/backoff, failure class와
  exact ack/defer replay tuple
- generic Runtime terminal namespace 위조 차단
- v3의 범위가 불명확한 session과 durable command replay 결과를
  `legacy-unscoped`로 명시적으로 격리

schema migration은 v1→v2→v3→v4 backup, checksum, round-trip, unknown
version fail-closed를 포함한다. 다만 기존 v3 파일의 production 전환에는 별도
offline preflight가 필요하다. Host를 정지하고 Ari Store의 미정산 Runtime Chat
0건을 확인한 뒤에만 migration permit을 발급해야 하며, rollback은
post-migration write 0을 증명한 경우에만 허용한다. 이 coordinated
preflight/restore 도구와 테스트가 아직 없으므로 v4 production rollout은
차단된 상태다. rolling Web/Host upgrade와 구 Host downgrade는 지원하지 않으며
같은 maintenance window에서 함께 재시작해야 한다.

## 7. 출력과 transcript

원시 JSONL output은 SQLite row로 무제한 적재하지 않는다. Agent Host runtime directory의 framed append log가 다음 필드를 가진다.

- session ID, generation, monotonically increasing sequence
- frame kind: `status`, `stdout`, `stderr`, `message`, `usage`, `terminal`
- payload byte length와 hash
- redacted payload

reader는 torn tail을 무시하고 마지막 정상 frame까지만 반환한다. cursor gap이나 generation mismatch면 authoritative session snapshot을 다시 요청한다. browser 응답은 bounded page와 `nextSequence`를 제공한다.

production stdout은 완전한 JSONL 한 줄을 strict UTF-8로 조립하고 schema allowlist와 exact structured redaction을 통과한 뒤에만 `status`, `message`, `usage`, `terminal` 등 안전한 frame으로 변환한다. raw stdout이나 부분 line은 `stdout` frame으로 보존하지 않는다. `stderr` kind는 protocol compatibility와 fake-process 검증을 위해 예약할 수 있지만 production child의 raw stderr payload를 담아서는 안 되며, 고정된 suppression code/counter만 허용한다.

## 8. Codex process policy

첫 adapter는 `codex exec --json`을 server-approved argv template으로만 실행한다.

- `shell: false`
- executable allowlist와 Windows shim 검증
- canonical workspace가 등록 workspace root 안인지 realpath와 symlink/junction 경계 검증
- read-only sandbox
- model과 reasoning은 Registry snapshot에서만 선택
- Web Search는 기본 `web_search="disabled"`로 고정하고, 승인된 Agent revision의 `web-search` grant가 RuntimeSession에 내구성 있게 결합·검증된 경우에만 live mode 후보가 된다
- 첫 grant 계약은 `web-search` 하나만 허용한다. grant는 prompt와 분리된 non-secret start provenance로 stage metadata, single-use launch ticket, durable start command/queue payload hash에 포함되며 Chat Runtime에서는 계속 거절한다
- prompt는 stdin
- child environment allowlist
- stdout은 bounded JSONL whole-line structured redaction 뒤에만 기록
- stderr는 raw text를 버리고 static suppression code/counter만 기록
- timeout/cancel에서 process tree 종료 확인

`--ephemeral`을 사용하는 동안 UI에는 “재개 가능한 Codex 대화”가 아니라 “재연결 가능한 Ari 실행 기록”으로 표시한다.

## 9. Web Gateway 계약

새 runtime session 시작은 기존 message dispatch 내부에서만 가능하다. 브라우저가 임의 executable, argv, cwd 또는 environment를 지정하는 public start API는 만들지 않는다.

브라우저에는 다음 read/cancel surface만 제공한다.

- `GET /api/runtime-sessions/:id`
- `GET /api/runtime-sessions/:id/output?generation=&afterSequence=&limit=`
- `POST /api/runtime-sessions/:id/cancel`

cancel은 loopback same-origin과 현재 사용자 approval policy를 다시 검사한다. 응답에는 prompt 원문, absolute path, command, environment와 credential reference를 포함하지 않는다.
output 응답은 Host framed page를 그대로 spread하지 않는다. `status | message | usage | web-search | terminal`의 kind별 public payload만 재구성하고 raw `stdout | stderr`, 검색 query·title, frame hash·byte length, 내부 item/thread ID와 checkpoint hash를 제거한다. `web-search`는 HTTPS 공개 origin의 query/hash 없는 출처 URL과 domain만 최대 20개 공개하며 localhost·IP·내부 host·credential 의심 값은 거절한다. `message` frame은 output read 뒤 다시 조회한 authoritative session이 `completed`이고 그 text가 DB final과 정확히 일치할 때만 공개한다. message frame은 관측됐지만 session terminal commit이 아직 끝나지 않았다면 page/cursor를 반환하지 않고 재시도를 요구한다. `scannedThroughSequence`는 숨겨진 frame까지 소비한 source cursor이므로 visible frame sequence에는 gap이 있을 수 있으며 `nextSequence`는 이 source cursor 다음 값을 가리킨다.

## 10. 구현 순서

1. protocol v3/schema v4와 coordinated migration·zero-write restore test
2. RuntimeSession DB state/outbox/idempotency
3. framed log writer/reader와 split/malformed JSONL parser
4. process policy와 fake Codex supervisor
5. lease owner scheduler와 cancel/timeout/recovery
6. Agent Host RPC와 Gateway client
7. Host-backed Codex Provider adapter
8. dedicated terminal claim/Store-first reconcile/exact ack와 bounded worker
9. message pending→session→assistant/usage exactly-once reconciliation
10. runtime status/output/cancel API와 오른쪽 inspector
11. 격리 실제 Codex read-only canary

각 단계의 테스트가 실패하면 다음 단계 완료를 주장하지 않는다.

## 11. 수용 기준

현재 진행 상태:

| 구분 | 상태 |
|---|---|
| state/outbox/idempotency, terminal recovery, redaction/finality, cancel policy/recovery | focused-verified |
| dedicated terminal ledger/RPC/reconciler/worker | direct-full-verified-production-disabled |
| v3→v4 cross-store preflight·lock·rollback core | focused-verified |
| strict maintenance artifact·read-only inspect | focused-verified |
| durable apply/restore core와 launcher gate | partial-verified; 실제 swap CLI pending |
| 전체 direct check, E2E, full secret scan | verified |
| fake Host slow-client/parallel load | verified; production/native 재검증 pending |
| Win32 Job controller installed restricted-service process audit | lifecycle/cancel/Host-exit/Broker-crash verified; exact orphan 0 |
| schema v5 controller journal/local-channel attestation | live Codex transport와 durable arm/termination/empty settlement 연결·검증 |
| v4→v5 offline preflight/source+backup permit/apply/failure rollback/zero-write downgrade | focused-verified; 6 files/43 tests |
| schema-v5 controller fence/CAS/outbox/recovery ledger API | live AgentHostDatabase sole-writer, Codex RPC와 terminal settlement 검증 |
| empty proof + RuntimeSession/job/terminal outbox-delivery atomic transaction | 실제 Host 및 Store canary로 verified |
| immutable bundle ACL, restricted-service-SID Broker, authenticated local IPC | OS-verified; explicit opt-in actual Codex launch verified |
| Agent Host N-API authenticated pipe/controller adapter | real-service data transport, exit ACK, bounded retry와 exact identity audit verified |
| Registry/prompt Work dispatch 후보와 Task 결과 정산 | explicit-opt-in verified; default disabled |
| 격리 빈 workspace Codex Provider canary | verified; restricted medium-integrity, read-only, actual usage measured |
| Host-owned 실제 Codex canary | verified; actual terminal/usage/controller empty |
| Store→Host→assistant/Usage→terminal ack canary | verified; exactly one assistant, Usage, ack |
| 현재 설치본 actual Broker crash audit | verified; Job-close, exact root/Broker orphan 0, service restart boundary ready |

- start command 10회 replay에서 session/job/process spawn 각각 1회
- DB transition/outbox 사이 crash에도 event 유실·중복 0
- prompt canary가 argv, DB, outbox, log, browser payload에 0건
- invalid UTF-8 prompt, prompt/workspace hash·byte count 불일치는 DB start mutation과 process spawn 0건
- stdout의 prompt/workspace/credential canary가 임의 chunk 경계로 분할되어도 framed log, SQLite, outbox, browser, export에 0건
- malformed UTF-8, oversized/unterminated JSONL은 raw/partial output 없이 static failure로 종료
- raw stderr canary가 모든 durable/public sink에 0건이고 고정 suppression code/counter만 관측됨
- `item.completed → turn.failed`는 성공 final 0건, `item.completed → turn.completed`는 assistant final과 terminal 정산 각각 1건
- 두 fake Codex session을 서로 다른 workspace에서 병렬 실행
- Gateway 재생성·browser refresh 뒤 동일 PID/generation에 warm attach하고 output sequence 누락 0
- Host 재시작 뒤 active session은 `interrupted/history-only`, 자동 spawn 0
- timeout/cancel 뒤 현재 session의 process tree와 handle orphan 0
- slow output client가 다른 session·heartbeat·scheduler를 막지 않음
- assistant message와 Usage가 같은 runtime session에 exactly once 연결
- terminal event와 authoritative session의 generation/version/provenance 불일치 시 Store mutation과 outbox ack 모두 0
- telemetry 미제공·부분 제공 terminal attempt를 measured 0으로 표시하지 않고 `unavailable`로 1회 기록
- 실제 Codex canary가 requested/resolved Runtime/model/reasoning과 일치

이 기준을 통과해도 AC-03A 완료일 뿐이다. 모든 활성 CLI, PTY, interactive login, terminal UI와 process-tree parity가 끝나기 전에는 AC-03 완료로 표시하지 않는다.
