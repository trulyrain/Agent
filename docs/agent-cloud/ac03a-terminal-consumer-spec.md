# AC-03A Runtime Terminal Consumer 실행 규격

상태: **전용 ledger/reconciler/worker 구현됨 — 최신 전체 gate와 production
activation 금지**

이 문서는 Agent Host의 terminal Runtime 결과를 Ari assistant message와 Usage로
exactly once 정산하는 durable consumer 경계를 정의한다. 이 단계는 Runtime
process를 시작하지 않는다. 기존 message dispatch, binary stage와 production
supervisor는 계속 비활성으로 유지한다.

## 1. 현재 상태와 P0

generic outbox를 사용하던 실험 reconciler는 제거했다. 현재 구현은 전용
delivery ledger, exact claim/ack/defer/status RPC, Store-first reconciler와
bounded worker만 사용한다. worker는 명시적 `enabled: true`가 없으면 동작하지
않으며 production runtime에서 생성하거나 import하지 않는다.

아직 닫히지 않은 P0는 다음과 같다.

1. 최신 starvation, Host `nextRetryAt` 재시도와 default-off 변경 뒤 focused/full
   gate를 사용량 한도 때문에 다시 실행하지 못했다.
2. 기존 schema v3 파일을 v4로 열기 전에 Host 정지와 Ari Store의 pending
   Runtime Chat 0건을 증명하는 coordinated offline preflight가 없다.
3. migration backup은 검증하지만, post-v4 write 0을 증명하고 정지된 Host에서
   복원하는 rollback 도구와 failure-injection test가 없다.
4. v4 무결성 검사는 tuple/FK/quick-check 중심이며 모든 timestamp/version/hash/
   payload bound의 startup 검증은 activation 전에 더 강화해야 한다.

해결 원칙:

- generic `published_at`은 Runtime Chat 정산 증거가 아니다.
- terminal consumer별 durable delivery ledger가 유일한 ack authority다.
- scan cursor는 공정한 탐색 위치일 뿐 완료 watermark가 아니다.
- Store commit이 항상 exact Host ack보다 먼저다.

## 2. 범위와 비목표

구현 범위:

- Agent Host protocol의 terminal consumer 전용 claim/ack/defer/status
- SQLite schema v4 migration과 검증된 pre-migration backup
- Runtime session의 immutable result-consumer routing
- event별 claim lease, exact tuple ack와 deterministic defer
- round-robin due page와 bounded background worker
- 안전한 aggregate observability

production rollout 범위에는 coordinated preflight와 zero-write restore가
추가로 필요하며 현재 구현 범위에서는 완료로 간주하지 않는다.

비목표:

- Runtime process start 또는 production message dispatch 연결
- Windows Job Object/native controller
- PTY/interactive terminal
- 다른 Work/Agent consumer의 실제 정산
- generic outbox API 제거

## 3. Immutable result consumer

모든 신규 RuntimeSession은 start 시 다음 enum을 고정한다.

```text
ari-runtime-chat-v1
none
```

- production Chat foundation만 `ari-runtime-chat-v1`을 사용할 수 있다.
- canary, migration probe와 내부 test는 기본 `none`이다.
- 값은 browser가 선택할 수 없고 server-side dispatch policy에서만 결정한다.
- session 생성 뒤 변경할 수 없다.
- 기존 schema v3 session은 `legacy-unscoped` migration marker로 보존하고 자동
  ack하지 않는다. production Runtime이 아직 비활성인 현재 기준선에서는 실제
  pending Chat session 0건을 migration preflight로 확인해야 한다.

future Work consumer는 새 enum과 별도 conformance를 추가한다.
`none`과 `legacy-unscoped` session은 Chat delivery로 materialize하지 않는다.
그 비적용성의 감사 근거는 immutable RuntimeSession route와 exact terminal
outbox tuple이며, Chat consumer가 해당 event를 성공 처리한 것처럼 ack하지
않는다. binding이 없는 `ari-runtime-chat-v1` session만 poison Chat delivery다.

## 4. SQLite schema v4

### `runtime_terminal_consumers`

| 필드 | 의미 |
|---|---|
| `consumer_id` | 고정 `ari-runtime-chat-v1` |
| `protocol_version` | consumer 계약 version |
| `scan_after_sequence` | 다음 round-robin 탐색 위치 |
| `state` | `active`, `paused` |
| `version` | CAS |
| `created_at`, `updated_at` | 감사 |

### `runtime_terminal_deliveries`

| 필드 | 의미 |
|---|---|
| `consumer_id`, `outbox_sequence` | 복합 기본 키/FK |
| `event_id`, `aggregate_id`, `aggregate_version` | exact event tuple |
| `state` | `pending`, `claimed`, `deferred`, `acknowledged` |
| `claim_owner_id`, `claim_nonce`, `claim_expires_at_ms` | bounded lease |
| `attempt_count`, `next_attempt_at_ms` | retry/backoff |
| `failure_code` | allowlist된 safe code |
| `acknowledged_at`, `created_at`, `updated_at` | 정산 감사 |
| `version` | CAS |

요구사항:

- outbox sequence와 event ID/aggregate tuple은 생성 뒤 불변이다.
- generic `state.transition`은 `runtime-session` aggregate와
  `runtime.session.*` event namespace를 쓸 수 없다. 전용 Runtime terminal
  transaction만 terminal outbox와 delivery를 함께 생성한다.
- `failure_code`에 예외문, session ID, prompt hash, path 또는 output을 넣지 않는다.
- `CHECK`, FK, enum, 길이/정수 상한과 상태별 nullable 규칙을 둔다.
- claim nonce는 opaque capability이며 로그/browser에 노출하지 않는다.
- generic `published_at` 값과 무관하게 전용 acknowledged row가 없으면 due
  delivery다.
- delivery ack 뒤에도 원 outbox는 감사 기준선으로 보존한다.
- 신규 terminal outbox와 같은 transaction에서, 해당 session의
  `resultConsumer`와 일치하는 pending delivery를 생성한다. outbox commit과
  delivery materialization 사이 crash window는 허용하지 않는다.

v3→v4 적용 전 Ari Store의 pending Runtime Chat 0건을 별도 coordinated
preflight로 확인하고, Host를 중지한 상태에서 동기 backup identity,
checksum/`quick_check`/`foreign_key_check`, round-trip, restart와 future version
fail-closed를 검증한다. 현재 rollback은 v4 적용 뒤 Host write가 0건임을
증명할 때만 verified pre-v4 backup 전체 복원으로 허용한다. claimed가 0이라는
조건만으로는 session/outbox/audit 유실을 막지 못하므로 충분하지 않다.

## 5. 전용 Host protocol

protocol version을 올리고 다음 internal RPC를 추가한다.

### `runtime.terminal.claimDue`

입력:

- consumer ID
- worker owner ID
- page limit
- event/time budget

Host transaction:

1. `next_attempt_at`이 due이고 lease가 없는 기존 delivery를 cursor 뒤부터 검색
2. 끝에 도달하면 한 번 wrap
3. exact tuple과 claim nonce를 묶어 `claimed`
4. scan cursor를 마지막 검사 sequence로 CAS

v3→v4 migration에서 기존 RuntimeSession은 모두 `legacy-unscoped`이므로 Chat
delivery로 backfill하지 않는다. integrity preflight는 `ari-runtime-chat-v1`
terminal outbox에 정확한 delivery가 없는 경우 fail closed한다. claim 호출이
outbox 전체를 lazy materialize하거나 scan cursor를 migration watermark로
겸용하지 않는다.

응답은 safe terminal event, immutable session lookup key와 claim capability만
포함한다. prompt, path, command, environment와 credential reference는 포함하지
않는다.

### `runtime.terminal.ack`

다음을 모두 exact-match해야 한다.

- consumer ID
- outbox sequence
- event ID
- aggregate ID/version
- claim owner/nonce
- delivery version

Store 정산이 먼저 끝난 뒤에만 호출한다. Host transaction은 delivery를
`acknowledged`로 바꾸고 claim을 제거한다. 응답 유실 뒤 같은 payload replay는
acknowledged 결과를 반환하며 다른 tuple/nonce는 409다.

### `runtime.terminal.defer`

deterministic poison 또는 transient event-level failure를 성공으로 ack하지 않고
safe failure code, bounded next retry와 함께 `deferred`로 바꾼다. claim tuple이
일치해야 하며 attempt count와 backoff 상한은 Host가 계산한다.

### `runtime.terminal.consumerStatus`

식별자 없는 aggregate만 반환한다.

- pending/claimed/deferred/acknowledged count
- oldest due age
- next retry time
- consumer state/version
- safe failure-code별 count

## 6. Per-event reconciliation

claimed event마다 다음 순서를 지킨다.

1. payload schema와 result-consumer가 `ari-runtime-chat-v1`인지 확인
2. authoritative RuntimeSession 재조회
3. event/session generation, terminal state, aggregate version과 provenance 확인
4. Ari Store에서 정확히 하나의 pending/replayed Runtime Chat binding 확인
5. `reconcileRuntimeChatTerminal()` exactly-once Store mutation
6. exact consumer ack

Store commit 직후 crash 또는 ack 응답 유실이면 claim 만료 뒤 같은 event가 다시
전달된다. Store는 message/Usage를 replay로 확인하고 exact ack만 다시 보낸다.

오류 분류:

| 분류 | 처리 |
|---|---|
| Host transport/global unavailable | page 중단, worker global backoff |
| Store I/O transient | 해당 event defer, bounded backoff |
| malformed payload/provenance/version | Store mutation 0, event defer, degraded |
| binding 없음 + `ari-runtime-chat-v1` | poison defer, ack 0 |

`none`과 `legacy-unscoped`은 terminal delivery 생성과 claim query에서 제외한다. 단순히
Ari Store에서 binding을 찾지 못했다는 이유로
`ari-runtime-chat-v1` terminal event를 버리지 않는다.

## 7. Background worker

`RuntimeTerminalReconciliationWorker`는 다음 계약을 가진다.

- process-global instance 하나
- explicit `enabled: true` activation gate; 미지정/false는 claim 0
- single-flight
- 중복 wake를 실행 중 pass 뒤 한 번으로 병합
- page limit, cycle event count와 wall-time budget
- backlog가 남으면 event loop에 양보한 뒤 follow-up
- global failure 5초→최대 5분 exponential backoff
- per-event backoff는 Host ledger가 소유
- Host `nextRetryAt`에 맞춘 healthy retry timer; 외부 wake가 없어도 defer 재시도
- 모든 timer `unref()`
- `wake()`, `stop()`, safe `status()`
- shutdown은 timer를 제거하고 새 claim을 중단
- HMR/중복 initialize에서 worker 중복 0

worker status는 다음 집계만 갖는다.

- enabled/running/stopped
- retry scheduled time/delay
- consecutive failure rounds
- last started/completed/succeeded time
- scanned/reconciled/replayed/acked/deferred
- pending/claimed/deferred count와 oldest due age
- 마지막 safe failure code

raw exception, event/session ID, prompt hash, path와 model output은 status, log,
browser에 넣지 않는다.

## 8. 필수 failure-injection

1. Store commit이 Host ack보다 항상 먼저 실행되는 barrier
2. Store commit 직후 crash, ack 직전 crash, ack commit 후 응답 유실
3. terminal outbox append와 pending delivery insert 사이 failpoint에서 둘 다 0
4. 각 crash/restart 뒤 assistant message와 Usage 정확히 1건
5. generic published지만 consumer ack 없는 event 재정산
6. already-reconciled Store replay 뒤 exact ack
7. page보다 많은 poison 뒤의 정상 event starvation 0
8. poison ack 0, restart 뒤 deferred retry 유지
9. malformed payload, binding 없음, provenance/version mismatch 격리
10. list/get/ack/defer transport failure와 Store I/O backoff
11. consumer/event/claim tuple mismatch ack 0
12. claim lease 만료와 두 worker 경쟁에서 Store/ack 중복 0
13. wake 100회에도 in-flight worker 1개
14. stop 뒤 timer/claim 재생성 0
15. v3→v4 backup, restart, rollback, future version fail-closed
16. 1,000-event bounded load와 later-event starvation 0
17. prompt/credential/path canary가 DB/status/error/log에 0건
18. worker 실행 중 stage/start/supervisor 호출 0
19. generic state RPC/DB에서 Runtime terminal namespace 위조 0

## 9. 구현 순서와 activation gate

```text
result-consumer/protocol 계약
  -> schema v4 migration
  -> exact claim/ack/defer
  -> per-event reconciler
  -> worker lifecycle/backoff
  -> safe status
  -> failure-injection/restart
  -> full check/secret scan
  -> production scheduling opt-in
```

각 단계의 focused test가 실패하면 다음 단계 완료를 주장하지 않는다. 이 묶음이
끝나도 Runtime process dispatch, Windows orphan-0와 실제 Codex canary가
남으므로 AC-03A 완료로 표시하지 않는다.
