# AC-10 Scheduled Assistant 실행 규격

상태: **AC-10A~D loopback/mock Provider executor, AC-10E Host notification core, AC-10F notification Web·Schedule read model·paused-first mutation·Host 기준 trigger preview·고정 Agent/model/revision 요약·명시적 구성 재고정·pause→resume provenance·보관→일시정지 복원(S7), AC-10G-1 request stage lease/reference-aware GC·AC-10G-2 durable Project/Thread lifecycle fence·startup recovery와 AC-10G-3 schema v10 bounded history query 구현. 승인 알림·native/closed-page delivery·실제 Provider 운영 결합 canary·나머지 AC-10G 보류**
작성 기준일: 2026-08-05

## 목표

Ari가 PC 재시작을 넘어 one-off·반복 Work를 정해진 지역 시간에 중복 없이 시작하고,
사용자가 next/last run, pause/resume, 이력, 승인과 예산 상태를 통제하게 한다.

## 단계

1. **AC-10A Schedule contract**: versioned Host aggregate, recurrence, timezone/DST,
   pause/resume/archive와 exact occurrence fence
2. **AC-10B Request blob**: 업무 지시 원문을 content-addressed Host blob에 저장하고
   aggregate/RPC/outbox에는 hash/count/reference만 유지
3. **AC-10C Durable dispatch**: next occurrence를 기존 scheduler lease/epoch와
   `queue_jobs`에 원자적으로 결합하고 duplicate/missed-run/overlap을 차단
4. **AC-10D Work composition**: schedule snapshot을 기존 Project/Thread/Agent team,
   permission, Provider/model revision과 예산 정책에 결합
5. **AC-10E Notification ledger**: 완료·실패·승인 필요 event의 민감정보 없는 inbox,
   quiet hours와 browser/desktop delivery
6. **AC-10F Scheduled UI**: create/edit/pause/resume/archive/restore/history, next/last run과
   timezone 표시를 desktop/tablet/360px에서 제공
7. **AC-10G 운영 gate**: restart/takeover, DST, clock jump, long-offline, budget,
   secret/accessibility canary

앞 단계가 실패하면 뒤 단계를 활성화하거나 완료로 표시하지 않는다.

## AC-10A 계약

- Schedule은 `assistant-schedule` aggregate이며 Agent Host가 sole writer다.
- 새 Schedule은 항상 `paused`로 생성한다. 명시적 activate가 미래 occurrence를
  계산한 뒤에만 `active`가 된다.
- 실행 원문은 aggregate에 저장하지 않는다. `blobRef + SHA-256 + byteCount`만 저장한다.
- Schedule은 정확한 Project와 선택적 Thread, `work` 모드에만 결합한다. Chat 응답을
  백그라운드에서 조용히 생성하는 경로는 제공하지 않는다.
- recurrence는 one-off, daily, weekly를 지원한다. IANA timezone을 검증하며 DST gap은
  해당 occurrence를 건너뛰고 overlap은 이른 instant 하나만 선택한다.
- `nextRunAt`과 `expectedVersion`이 모두 일치해야 dispatch occurrence를 기록한다.
- pause는 `nextRunAt`을 제거한다. one-off dispatch는 `completed`, 반복 dispatch는 다음
  occurrence가 있는 `active`로 전이한다. 삭제는 비파괴 `archived`다.
- mutation은 durable idempotency key와 state/outbox transaction을 사용한다.

## AC-10C durable dispatch 계약

- Host heartbeat만 현재 scheduler lease/epoch를 사용해 due Schedule을 스캔한다.
- exact occurrence의 expected Schedule version, state/outbox와 queue job은 하나의
  SQLite immediate transaction에서 변경된다.
- job ID는 `scheduleId + scheduledFor`의 SHA-256에서 결정되며 같은 occurrence의
  replay와 takeover가 두 번째 queue job을 만들지 못한다.
- queue payload에는 Project/Thread와 request의 blob reference/hash/count만 있으며
  업무 지시 원문, credential, workspace 절대경로는 없다.
- 기본 5분 grace 뒤 `skip`은 다음 미래 occurrence로 전진하고, `run-once`는 밀린
  occurrence 하나만 queue한 뒤 backlog를 건너뛴다.
- 이전 occurrence job이 queued/running이면 `overlapPolicy=skip`이 새 job을 만들지
  않고 다음 미래 occurrence로 전진한다.
- 이 job을 실제 Run으로 composition하고 완료시키는 consumer는 AC-10D에서만 추가한다.

## AC-10D durable Work composition 계약

- `assistant.schedule.dispatch` 전용 claim만 사용하며 Runtime/Tool 등 다른 queue job을
  가져오지 않는다.
- Schedule은 역할별 Agent definition/package catalog revision과 digest,
  Provider/model/runtime revision, reasoning, permission policy ID/hash를 snapshot한다.
- composer는 package digest가 catalog에 남아 있고 evaluation-passed이며 exact Agent
  definition revision과 일치하는지 Run 생성 전에 재검증한다.
- deterministic Run ID와 idempotency key로 orchestration Run, Plan, approval을 만들고
  Project/Thread, request hash, policy hash와 budget을 고정한다.
- package 누락·미평가·변조 및 composition 없는 legacy Schedule은 Run 생성 전에
  fail closed한다. Host aggregate, Run/Plan, queue/outbox/RPC에는 raw request와
  credential을 넣지 않는다. 실행 시 Web 대화 호환 projection에는 사용자 Message와
  `WorkRun.objective`로 원문이 저장되므로 Host SQLite 원문 누출 0과 Web Store 보존
  범위를 혼동하지 않는다.
- canonical 역할 계약은 `main` 1개, `verifier` 1개와
  `researcher|coder|analyst` 중 최소 1개다. legacy `research`와 임의 역할은 fail closed한다.
- v1은 Host graph의 sensitivity가 `internal`로 고정되어 있다. `public` 및
  `confidential` Project는 graph mismatch로 실행하지 않으며 composition v2에서
  sensitivity snapshot을 도입하기 전까지 지원한다고 표시하지 않는다.

### AC-10D Host→Web execution handoff

- composer는 승인된 Run과 함께 deterministic `assistant.schedule.execute` job을 만들고,
  원래 dispatch job은 execution job이 durable하게 존재한 뒤에만 완료한다.
- Web gateway consumer는 schedule execution job type만 claim한다. claim/renew/ack/defer는
  Host scheduler lease와 exact queue attempt로 fenced되며 stale ack는 `409`다.
- 업무 원문은 RPC/queue/outbox에 넣지 않는다. authenticated loopback 전용 byte endpoint가
  현재 claim의 blob reference/hash/count를 다시 검증한 뒤에만 전달한다.
- gateway worker는 실행 중 lease를 갱신하고 성공 시 exact ack, 일시 실패 시 bounded defer하며
  request buffer를 모든 경로에서 zeroize한다. 예외 원문은 durable failure code에 넣지 않는다.
- Web callback은 Host Run/Plan graph를 exact 검증한 뒤 모든 frozen Agent definition/package,
  Provider 또는 Runtime owner profile, model/runtime revision, reasoning과 permission aggregate를
  첫 Provider 호출 전에 일괄 재검증한다. package catalog revision이나 current Agent/model이
  달라지면 자동 대체하지 않고 재바인딩이 필요한 stale execution으로 fail closed한다.
- revision/policy/package drift는 Host terminal failure로 닫지만, exact binding이 유지된
  상태의 adapter readiness 실패나 open circuit은 queue attempt를 bounded defer한다.
  일시 장애가 복구되면 동일 composition으로 다시 검증하며 장애 중에는 Web projection과
  Provider 호출을 만들지 않는다.
- Host와 Web Store는 하나의 전역 transaction이 아니다. Web Store 안에서는 사용자 Message,
  Run, specialist Task와 초기 Event를 한 atomic mutation으로 projection하며, 이미 존재하는
  projection은 commitment가 모두 같은 exact replay만 허용한다.
- `executePrecomposedScheduledWork`는 Host Run/Plan을 재생성하거나 다시 승인하지 않고
  specialist → verifier → Main synthesis를 고정된 선택으로 실행한다. terminal replay는
  Provider를 다시 호출하지 않는다. 실행 소유권을 잃은 비종료 projection은 `interrupted`로
  닫고 자동 재실행하지 않는다. 사용자 취소는 별도 `cancelled` 의미를 유지한다.
- 성공·실패 종료 시 Web Run, 선택적 assistant Message와 terminal Event를 하나의 Store
  mutation으로 먼저 봉인한 뒤 Host를 정산한다. Host 정산 실패는 queue를 defer하고,
  다음 claim은 봉인된 결과로 Host만 재정산해 Provider를 다시 호출하지 않는다.
  Web/Host terminal 상태가 의도된 mapping과 다르면 ack하지 않는다.
- 같은 mutation에서 남은 active specialist Task를 실패=`skipped`, 취소=`cancelled`,
  소유권 중단=`interrupted`로 닫고 전체 Task terminal hash를 Run/Message/Event commitment에
  포함한다. terminal redelivery는 결과·assistant·Event·Task commitment를 모두 재검증한다.
  명시적 사용자 취소는 먼저 `cancelRequestedAt`을 저장하고 scheduled terminal을 봉인한
  뒤 Host를 취소하므로 취소와 재시작 중단이 뒤바뀌지 않는다.
- Next Node startup instrumentation이 첫 browser/API 요청과 무관하게 AriRuntime을
  초기화하고 worker를 시작한다. browser 요청 0 운영 subprocess canary는 AC-10G에 남긴다.

### AC-10E Host notification core

- `assistant-notification-policy` singleton과 `assistant-notification` inbox item은
  Agent Host `aggregate_states`/outbox의 versioned aggregate다. 기본 외부 채널은 모두
  비활성이고 inbox 기록은 quiet hours와 무관하게 즉시 남는다.
- Scheduled execution의 exact claim, source dispatch에서 결정되는 execution/Run ID와
  완료된 dispatch의 schedule/version/project/thread/request/composition/occurrence, durable
  orchestration terminal Run/project/thread/request/policy provenance를 Host가 직접 검증한다.
  dispatch/ID 검증은 execution claim과 request byte read 전에 수행해 변조된 job을 Web
  worker나 Provider에 노출하지 않고, terminal Run 검증은 ACK에서 다시 수행한다.
  완료·실패·취소·중단
  알림, content-free outbox, 채널별 delivery job과 execution ACK는 하나의 SQLite immediate
  transaction으로 commit되며 중간 failpoint는 전체 rollback한다.
- 알림과 delivery payload에는 enum kind/outcome, Project/Thread UUID, Host가 생성한
  opaque scheduled Run ID와 schedule/job의 단방향 SHA-256 reference 및
  timestamp만 허용한다. objective, result, error, Provider/model, path, credential과 request
  hash/reference는 넣지 않는다. 후속 알림 consumer는 사용자가 알림을 열 때 별도 권한
  Thread/Run 조회로 상세를 가져와야 한다.
- browser와 desktop은 별도 job/state/claim/ACK/defer 경계를 가진다. 한 채널의 성공이 다른
  채널의 실패나 retry를 소거하지 않는다.
- quiet hours는 IANA timezone 기준 start inclusive/end exclusive다. 자정 교차를 지원하고
  DST gap의 종료는 첫 유효 local instant, overlap의 종료는 늦은 instant를 사용한다.
  claim 직전에 현재 정책을 재검증해 새 quiet hours는 defer하고 비활성화된 pending 채널은
  ledger와 job을 원자적으로 suppress한다.
- policy, read와 archive mutation은 expected version + idempotency key로 exact replay된다.
  notification 목록은 생성시각/project/state를 SQL에서 먼저 필터·정렬한 뒤 bounded limit을
  적용한다. `(createdAt, notificationId)` keyset과 opaque cursor는 같은 timestamp에서도
  page 중복·누락을 막고 filter-before-limit 및 DB restart continuation을 유지한다.

### AC-10F notification Web slice

- same-origin loopback API는 Host cursor를 Project/state 필터와 일치 검증하는 opaque Web cursor로
  투영하고 최대 50개만 허용한다. Inbox list/detail 공개 projection은 Host의
  execution/dispatch/schedule reference와 delivery 내부 identity를 반환하지 않는다. delivery
  claim endpoint는 ACK/defer에 필요한 opaque `jobId`, attempt와 lease 만료 시각만 별도
  반환한다. cursor는 pagination token이며 권한 경계가 아니다. 성공과 오류 응답은 모두
  `no-store`다.
- policy/read/archive mutation은 browser operation UUID에서 서버가 Host idempotency key를
  파생하며, lost-response replay 뒤에도 authoritative current aggregate를 다시 읽어 과거
  version이 UI를 되돌리지 않게 한다. browser consumer/channel, 한 번에 1건, 60초 lease와
  defer code/delay는 서버가 고정한다. desktop 활성화 입력은 받지 않는다.
- Settings의 알림 정책은 기존 Ari JSON과 분리된 Host 정책으로 저장한다. browser permission
  prompt는 명시적인 사용자 버튼에서만 호출하며, permission 승인 전 channel enable을
  차단한다. native desktop과 closed-page push는 사용 불가로 표시한다.
- Inbox는 기존 live Run 항목을 유지하면서 Host ledger의 unread/read/archived 항목과 cursor
  더 보기를 결합한다. ledger 장애가 Chat/Work bootstrap 또는 기존 승인 Inbox를 차단하지
  않으며, item을 열 때 exact Project/Thread/Run으로 이동하고 version-fenced read를 기록한다.
- page-open consumer는 exact loopback·visible document·이미 granted permission에서만 claim한다.
  content-free 고정 문구와 stable notification tag를 사용하고 표시 성공 뒤에만 ACK한다.
  표시 실패만 고정 defer하며 표시 뒤 ACK 응답 유실은 defer하지 않는다. ACK/defer의 응답
  유실 재시도는 아직 durable receipt가 아니므로 exact delivery replay를 보장한다고 주장하지
  않는다.
- approval gate notification producer, native desktop toast와 브라우저 종료 뒤 push는
  아직 구현되지 않았다. 브라우저가
  닫힌 상태의 push는 subscription/VAPID 및 AC-07 원격 보안 gate 없이는 지원하지 않는다.
- 현 notification list는 generic aggregate JSON을 filter/order하므로 장기 원장에서는 전체
  scan/sort 비용이 증가한다. AC-10G 운영 전 dedicated indexed projection 또는 명시적 보존
  상한과 성능 canary를 추가해야 한다.

### AC-10F Schedule read model Web slice

- Agent Host는 `assistant.schedule.get/list/history` typed RPC를 제공한다. 목록은 Project와
  상태를 SQL에서 bounded limit 전에 적용하고 기본 범위에서 archived를 제외한다.
  `(createdAt, scheduleId)` keyset cursor는 같은 생성시각과 재시작 뒤에도 순서를 유지하며
  Project/state 조건에, history cursor는 exact Schedule과 version 순서에 결합된다. cursor는
  pagination token일 뿐 권한 경계가 아니며 모든 필터는 cursor와 별도로 다시 검증한다.
- Host read model은 request blob/hash/count/reference, frozen composition의 내부 ID·hash,
  queue job/event identity와 절대 경로를 반환하지 않는다. composition v2는 캡처 시점의
  bounded Agent·Provider/Runtime·model 표시 이름과 revision만 안전 요약으로 투영한다.
  Web 목록과 mutation 응답은 기존 `captured|missing` 상태만 유지하고, 상세 GET만 명시적
  화이트리스트로 `available|legacy|missing` 요약 상태와 안전 요약을 공개한다. 없는
  Schedule의 detail/history는 고정 `404`이며 모든 성공·오류 응답은 `no-store`다.
- same-origin loopback API는 빈 값·중복·미지원 query를 거절하고 최대 50개만 허용한다.
  Web cursor는 Project/states 또는 path의 Schedule ID와 일치하지 않으면 Host 호출 전에
  `400`으로 닫힌다.
- Web Agent IDE의 독립 `Schedules` surface는 목록, cursor 더 보기, Project/state 필터,
  next/last dispatch, 정책, 구성 상태와 안전한 상태 이력을 표시한다. 목록·상세는
  독립 스크롤하며 560px 이하 pane에서는 단일 목록/상세 전환과 focus restore를 사용한다.
  Schedule Host 장애는 Chat composer와 다른 Workbench surface를 차단하지 않는다.
- “실행 요청 전달”은 Work 완료가 아니며 실제 결과와 산출물은 Inbox/Run에서
  확인하도록 표시한다.

### AC-10F Schedule mutation Web slice

- Agent Host는 `assistant.schedule.create/update/activate/pause/archive` private typed RPC와
  완료된 create/update mutation만 찾는 read-only `assistant.schedule.replay` probe를 제공한다.
  create/update는 `operationIntentHash`와 idempotency key를 같이 검증하고, 완료된
  exact transition은 후속 상태 전이·Host 재시작 후에도 원래 버전의 안전한 read model로
  replay한다. intent가 다르거나 완료되지 않은 operation은 fail closed한다.
- Work 지시는 authenticated private binary endpoint에서 exact `Content-Length`, 고정 content type,
  no content/transfer encoding, strict UTF-8, 최대 1 MiB를 검증한 뒤 content-addressed store에
  staging한다. client/server buffer는 처리 후 zeroize하며 RPC·read model·Web 응답에
  원문, blob reference/hash/count를 실어 보내지 않는다.
- same-origin Web `POST /api/assistant/schedules`, `PATCH /api/assistant/schedules/:id`와
  `activate|pause|archive` action은 query·content type·streamed body를 bounded strict schema로
  검증하며 모든 성공·오류 응답을 `no-store`로 보낸다. browser operation UUID에서
  deterministic Schedule ID·action-scoped Host idempotency key·intent hash를 파생한다.
- replay probe는 Registry composition capture와 지시 staging 전에 수행한다. 첫 probe miss 후
  preflight에서 version/aggregate conflict가 발생하면 두 번째 probe로 동시 완료된 same-operation
  replay를 재확인해 false `409`와 원문 재-staging을 차단한다. 다른 operation의 stale
  version은 staging 전에 `409`로 종료한다.
- 생성은 active `internal` Project와 그 Project의 active `work` Thread만 허용하며,
  browser가 Provider/model/package ID를 선택하게 하지 않는다. 서버가 현재 Registry에서
  평가·publish된 Main 1개, Verifier 1개, `researcher|coder|analyst` 전문 Agent
  1개 이상의 package/Agent/Provider/model/runtime/reasoning/permission revision을 고정하고
  policy snapshot hash를 재검증한다. 새 Schedule은 항상 `paused`로 생성한다.
- 수정은 `paused`에서만 가능하다. instruction을 새로 입력하지 않으면 기존
  write-only request를 읽거나 교체하지 않는다. 일반 수정과 지시 교체는 frozen composition을
  유지하며, 사용자가 `bindingUpdate: refresh`와 전문 역할을 명시한 경우에만 서버가 현재
  등록·평가된 구성을 재캡처한다. 재고정은 Schedule에 저장된 Project/Thread만 사용한다.
  활성화는 Thread와 완전한 frozen composition이 있어야 다음 미래 occurrence를 계산한다.
- UI는 paused 상태의 수정/활성화(재개)/보관, active 상태의 일시정지,
  completed 상태의 보관과 archived 상태의 복원만 노출한다. 확인·dirty-discard dialog는 focus trap/restore와
  `Esc`를 지원하고, validation은 필드와 `aria-describedby`로 연결한다. `409`에서
  입력 초안을 유지하고 authoritative state를 다시 읽으며, 보관·Project 이동으로
  현재 filter에서 사라진 항목은 선택과 focus를 안전하게 회수한다.

### AC-10G-1 request staging retention과 scope preflight

- request sidecar root는 canonical Agent Host DB path의 SHA-256 namespace인
  `databases/<namespace>` 아래에 두고 `owner.json`으로 DB owner를 고정한다. 서로 다른
  DB는 같은 상위 storage directory를 사용해도 blob·lease·GC 경계를 공유하지 않는다.
- private binary staging은 content-addressed request와 함께 opaque stage ID, 생성 시각과
  15분 만료시각을 durable lease metadata로 기록한다. create와 지시 교체 update는 exact
  stage ID, owner, blob reference/hash/count, UTF-8 integrity를 다시 검증하고 같은 in-process 및
  cross-process operation lock을 durable Host mutation 성공까지 유지한다. 성공 뒤에만 lease를
  소비하며 실패는 exact retry를 위해 만료 전 lease를 남긴다. 이미 완료된 operation replay는
  새 lease나 staging을 요구하지 않는다.
- sweep은 Host 시작 시, staging 직후와 heartbeat에서 최대 15분 간격으로 실행한다. active
  stage lease, 모든 `assistant-schedule` aggregate, `queued|running` 상태의
  `assistant.schedule.dispatch|assistant.schedule.execute` job이 참조하는 blob을 보호한다.
  lease 만료와 별도로 1시간 orphan grace를 지난 미참조 blob·write temporary file만 삭제한다.
  참조 snapshot은 operation lock 안에서 새로 읽어 mutation/GC race를 막는다.
- GC는 owner와 blob/lease tree 전체의 파일명·크기·hash·real path를 삭제 전에 검증한다.
  unknown entry, 손상 metadata, symlink/junction 또는 namespace escape가 하나라도 있으면
  아무것도 삭제하지 않고 `schedule_request_gc_failed`로 fail closed한다.
- pre-namespace legacy root는 현재 DB aggregate/job이 참조하는 blob만 hash·size·strict UTF-8
  검증 후 새 namespace로 복사한다. legacy 미참조 bytes는 자동 이관·삭제하지 않는다.
- 서버 Registry composition capture는 `temporary=true`이거나 `expiresAt`이 남아 있는 Thread를
  신규 Schedule 및 지시 교체에 사용하지 않는다. 이는 capture-time preflight이며 기존
  Schedule과 이후 Project/Thread lifecycle 변경을 지키는 durable fence의 첫 입력 검증이다.

### AC-10G-2 durable Project/Thread lifecycle fence

- Agent Host는 Project와 Thread별 versioned `assistant-schedule-scope` aggregate를 소유한다.
  prepare/commit/abort와 operation status는 operation UUID, intent hash, Store revision,
  실행 적격성 hash와 generation만 보존하며 Project 지시, workspace 절대경로와 credential은
  Host state·outbox·RPC에 넣지 않는다. pending intent는 TTL로 자동 해제하지 않는다.
- Schedule create, instruction 교체 update와 activate는 현재 Project/Thread scope generation과
  eligibility hash를 캡처한다. due dispatch transaction은 이 commitment를 다시 검증하고,
  scope가 pending·archived·deleted이거나 generation/hash가 달라지면 queue job을 만들지 않고
  Schedule을 `paused`/`scope-blocked`로 전이한다. commitment가 없는 legacy active Schedule도
  실행하지 않는다.
- Project의 실행 관련 metadata·sensitivity·archive/restore/delete, Thread의 mode·move·
  archive/restore/delete, Project workspace rebind는 same-origin bounded Web mutation에서
  `operationId + expectedUpdatedAt`을 요구하고 Host prepare → Ari Store strict CAS → Host commit
  순서로 수행한다. active/paused Schedule 또는 queued/running Schedule work가 남은 scope의
  비복원 mutation은 `409`로 차단한다. title/pin처럼 commitment에서 제외된 metadata만
  strict Store CAS로 갱신한다.
- Store mutation 실패는 exact source에서만 abort하고, 응답 유실 뒤 exact target은 commit으로
  수렴한다. source/target 어느 쪽도 아닌 상태나 Host 정산 불확실성은 pending fence를 유지한다.
  browser는 network/5xx/503 retry에 같은 operation UUID와 최초 CAS를 재사용하고, 확정된
  success/4xx에서만 이를 폐기한다. `409`에서는 입력을 보존하고 authoritative state를 다시 읽는다.
- startup은 다른 Schedule worker보다 먼저 paged pending scope를 조회한다. Ari Store가 exact
  source이면 abort, exact target이면 commit하고, 모호한 상태는 계속 fenced 상태로 둔다.
  그 다음 만료된 임시 Thread를 content-free deterministic operation으로 한 건씩 같은 fence에
  통과시킨다. Host가 없거나 recovery가 불가능하면 purge 전체를 건너뛰되 Chat/Provider 초기화는
  계속한다.
- workspace binding은 Store commit 전에 파일시스템 대상을 준비하되 Host에는 root digest만
  전달한다. deterministic binding ID와 operation replay로 commit 응답 유실을 복구하고,
  파일시스템 오류나 linked path를 browser 오류에 노출하지 않는다.

### AC-10G-3 bounded history query와 schema v10

- schema v10은 `outbox_events`에서 `aggregate_type = 'assistant-schedule'`인 행에만
  `(aggregate_id, aggregate_version, sequence)` partial index를 추가한다. history의 head와
  cursor page query 및 provenance query는 exact Schedule ID와 version/sequence를 이 index로
  찾으며 unrelated aggregate 전체를 scan하지 않는다.
- provenance query는 lifecycle ledger 전체의 version 연속성·유일성과 activation/pause 경계를
  SQL에서 검증하되 Node에는 summary 1행과 현재 page가 요청한 `(sequence, aggregateVersion)`의
  activation detail만 반환한다. page 밖의 손상된 pause/scope-blocked payload도 fail closed하지만
  raw payload는 결과나 오류에 싣지 않는다.
- 코드 계약은 global RPC protocol v5, Host `0.4.6-ac10g3`, DB schema v10이다. 기존 v9 DB를
  암묵적으로 열거나 online migration하지 않는다. Host를 중지한 상태의 exact v9 image만
  `npm run upgrade:agent-host:v10`으로 명시적으로 올린다.
- offline upgrade는 sidecar·live writer·hard-linked source·artifact collision을 먼저 거절하고,
  source/backup/target의 byte identity, migration manifest/checksum과 schema fingerprint를 검증한다.
  backup과 receipt는 owned file identity를 추적하는 no-replace hard-link publication을 사용해
  경합 중 생긴 외부 경로를 덮어쓰거나 삭제하지 않는다.
- `npm run rollback:agent-host:v10`은 receipt와 backup에 정확히 대응하고 migration 이후 write가
  없는 v10 image만 byte-exact v9로 복원한다. post-migration write, fingerprint drift, dangling
  path와 publish/restore race는 fail closed하고 가능한 모든 image와 외부 artifact를 보존한다.
- 단계별 injected failure와 같은 프로세스의 재실행 수렴은 검증했지만, 실제 process hard-kill로
  남은 stale maintenance lock이나 hard-link 교체 사이 link-gap의 자동 복구는 아직 검증하지
  않았다. 이 항목은 AC-10G 후속 운영 gate이며 완료로 간주하지 않는다.

### AC-10F-S7 보관 Schedule 복원

- 복원은 `archived → paused` 전이만 허용한다. trigger, request blob commitment, frozen
  composition, 이전 dispatch/실행 metadata와 `createdAt`은 보존하고 version, current scope
  commitment와 `updatedAt`만 전진한다. `nextRunAt`을 계산하지 않고 dispatch/execution queue
  job도 만들지 않는다. 사용자는 복원 뒤 구성을 확인하고 별도 activate를 수행해야 한다.
- same-origin Web restore body는 `operationId + expectedVersion`만 받는다. timestamp,
  Project/Thread, scope generation/hash, `nextRunAt`과 다른 caller-controlled 필드는 strict
  schema에서 거절한다. 서버는 Schedule에 저장된 Project/Thread ID로 현재 runnable scope를
  재캡처하며 missing/archived/deleted/temporary/expiring scope는 Host mutation 전에 `409`로
  닫는다.
- lost-response replay는 Schedule/Store scope 조회와 재캡처보다 먼저 수행한다. 같은
  action-scoped idempotency key와 expected version의 완료 전이가 있으면 현재 scope가 이후
  보관되었더라도 원래 `paused` 결과로 수렴한다. 첫 replay miss 뒤 concurrent restore가
  완료된 경우 두 번째 replay로 수렴하며 다른 version/state는 fail closed한다.
- Host restore는 open scope commitment를 같은 immediate transaction에서 다시 검증하고
  state/outbox/command의 `assistant.schedule.restored` durable event를 원자적으로 기록한다.
  public history는 `restored` action을 명시적으로 투영한다. 복원 뒤 활성화는 activation
  provenance v2의 `archive-restore` 경계와 history schema v3를 사용해 archive/restore
  version·시각과 exact activated-from version을 표시한다.
- history query는 aggregate version 1..N, 모든 archive/restored 쌍, pair 사이 허용 event,
  latest complete restore boundary와 activation 순서를 전체 lifecycle에서 검증한다. 누락·중복·
  역전·미완료 pair, 손상 payload 또는 page 밖의 불가능한 interval은 raw payload를 노출하지
  않고 generic integrity failure로 닫는다. schema v2인 기존 initial/resume history는 재작성하지
  않는다.
- 복원 성공 UI는 archived filter에서 current filter로 전환해 복원된 Schedule을 선택하고
  상세 제목으로 focus를 옮기며 polite status로 `paused`/자동 실행 없음/별도 활성화를 알린다.
  desktop/768px/360px에서 확인 dialog `Esc`, 원래 버튼 focus restore와 overflow/keyboard
  계약을 유지한다.
- 현재 코드 계약은 global RPC protocol v6, Host `0.4.7-ac10f-s7`, DB schema v10이다.
  protocol v5/Host `0.4.6-ac10g3`은 AC-10G-3 당시 schema v10 migration evidence로만
  보존하며 현재 Web/Host 조합은 health negotiation에서 이를 거절한다.

## 아직 활성화하지 않는 기능

- native OS toast, closed-page push와 approval-required 생성 경로
- 예산 예약과 background approval
- Host due dispatch → Web claim/renew → immutable package instruction load → 실제 운영 Provider
  → ack를 한 번에 검증하는 결합 canary
- `public`/`confidential` Project sensitivity snapshot과 migration
- cross-process stale lock의 PID reuse 오인으로 인한 가용성 저하 방지, 실제 process hard-kill 뒤
  maintenance lock과 hard-link 교체 link-gap 자동 복구, DB 이동·동일 경로 교체 시 sidecar
  namespace 이관/복원 절차
- 둘 이상의 Web process를 지원할 경우 startup recovery와 lifecycle prepare를 process 외부에서
  직렬화하는 Host-owned gate

따라서 Web control을 노출한 것은 loopback 기준선 사용을 의미할 뿐이다. Demo
Provider 테스트만으로 운영 Provider 예약 업무나 AC-10 전체가 검증됐다고 표시하지 않는다.

## AC-10A evidence

- one-off/daily/weekly의 strictly-after 계산
- `Asia/Seoul` 지역 시간 변환
- `America/New_York` spring gap skip과 fall overlap earlier 선택
- 잘못된 IANA timezone과 중복 weekday 거절
- paused create → active → exact dispatch → next occurrence → pause
- DB close/reopen 뒤 동일 aggregate 복구
- one-off completed, stale version과 잘못된 occurrence 거절
- 동일 create idempotency key replay
- durable payload에 request 원문 없음

## AC-10B evidence

- 1 MiB 이하 strict UTF-8 request만 허용
- `blobs/sha256/<prefix>/<digest>` immutable write와 restart read
- blob reference, expected hash와 byte count를 모두 다시 검증
- traversal, 변조, 잘못된 UTF-8와 oversized payload 거절
- 실제 request canary는 blob에만 존재하고 SQLite aggregate/outbox byte scan 누출 0
- raw request를 오류, event 또는 command payload에 넣지 않음

## AC-10C evidence

- state/outbox/durable command/queue의 두 failure point 원자 rollback
- exact occurrence queue 1건과 동일 tick replay 0건
- 만료된 owner epoch 거절과 takeover owner의 queue 1건
- Host heartbeat가 lease recovery 뒤 due Schedule을 queue함
- long-offline `skip`과 `run-once`가 과거 backlog를 반복 생성하지 않음
- 이전 queued job이 남은 다음 occurrence에서 overlap job 0건
- Schedule 집중 테스트 13건과 Service 포함 집중 테스트 26건 통과

## AC-10D composition evidence

- 평가 통과 package 두 개를 역할별 exact digest/revision으로 재검증
- request/policy/budget-bound deterministic Run과 approved Plan, ready→main dependency 생성
- 같은 queue job 재호출에서 두 번째 Run/Plan 0건
- 미등록 package는 queue failed, orchestration Run 0건
- schedule 전용 claim 중 unrelated Runtime queue state/attempt 변화 0건
- AC-10A~D 집중 테스트 28건 통과

## AC-10D handoff evidence

- execution job 전용 claim이 unrelated Runtime job을 소비하지 않음
- exact attempt가 다른 renew/ack/defer와 replay ack를 `409`로 거절
- protected byte endpoint가 active claim과 blob hash/count를 모두 재검증
- gateway worker 동시 wake에서 handler 1회, 성공 exact ack 1회
- handler 실패 시 exception detail 없는 bounded defer와 request buffer zeroize
- Host precomposed Run/Plan exact graph 검증과 canonical policy commitment 검증
- 역할별 frozen Registry/package binding을 모두 선검증한 뒤에만 Provider 호출
- Web Store Message/Run/Task/Event atomic projection과 changed commitment replay 거절
- precomposed specialist → verifier → Main synthesis Demo Provider 실행
- 같은 terminal execution replay에서 Provider 재호출 0
- stale model revision에서 Web projection과 Provider 호출 0
- readiness false/adapter exception에서 Host terminal 처리 없이 defer, 복구 후 동일 실행
- Web terminal atomic commit 뒤 Host 정산 2회 실패와 retry에서 assistant 중복 0,
  Provider 재호출 0
- Web completed/Host failed mismatch에서 ack 거절
- terminal result/Task 변조와 marker 없는 비정상 terminal replay ack 거절
- 사용자 취소 Store-first terminal과 active Task 원자 종료, ACK-loss replay
- worker ownership 중단은 `interrupted`, 명시적 사용자 취소는 `cancelled`
- Next startup hook의 Node 초기화, Edge 제외와 오류 전파

## AC-10E Host notification evidence

- deterministic ID·sealed dispatch·terminal Run provenance 검증 뒤
  notification/outbox/channel jobs/execution ACK 원자 commit
- browser/desktop 채널별 독립 claim/ACK/defer와 한 채널 성공 후 다른 채널 pending 유지
- quiet-hours 자정 교차, DST gap 첫 유효 종료, overlap 늦은 종료와 claim-time 정책 재검사
- policy/read/archive lost-response exact replay와 생성시각/project/state 선필터 목록
- notification/outbox/job payload의 objective/result/error/provider/model/path/request hash·ref 원문 0

## AC-10F notification Web evidence

- Host keyset cursor의 equal timestamp, project/state 선필터, malformed cursor, DB restart와
  authenticated RPC round-trip 검증
- same-origin API의 filter-consistent cursor, public projection, server-fixed browser claim/ACK/defer,
  desktop enable 차단, bounded JSON/content-type 거절, current aggregate replay와 모든 오류
  `no-store`
- Settings의 explicit permission gate, quiet-hours/IANA validation과 독립 Host save boundary
- page-open consumer의 display-before-ACK, display failure-only defer와 ACK-loss no-defer
- notification unit/API contract 집중 검증 6 files / 51 tests와 전체 gate 211 files / 1,448
  tests, typecheck, Agent Host build, production build, restart recovery와 secret scan을 통과했다.
  mocked policy API와 fake Notification 기반 Settings E2E는 desktop/768px/360px 3개 viewport에서
  통과했지만 실제 Host→Inbox→OS notification→ACK 결합 canary로 해석하지 않는다.

## AC-10F Schedule read model Web evidence

- Host Project/state 선필터, archived 기본 제외, equal-createdAt keyset, restart continuation,
  filter-bound cursor, detail/history 404와 content-safe projection을 검증했다.
- same-origin list/detail/history API의 빈 값·중복·미지원 query 거절, Project/state/path-bound
  Web cursor, 모든 성공·오류 `no-store`와 request/composition/job identity 비노출을 검증했다.
- focused Host/API/UI 검증 6 files / 73 tests와 전체 gate 214 files / 1,463 tests,
  secret scan, typecheck, Agent Host build, 전체 lint, production build와 Host restart recovery를
  통과했다. mocked Schedule API E2E 6건은 desktop/768px/360px에서 pagination, keyboard/tab,
  540px 동적 pane focus restore, keyboard Project 전환과 exact projectId 재조회, overflow·전체
  axe 접근성과 Host 503의 composer 격리를 통과했다. 이는 실제 Provider로
  예약 Work를 실행한 운영 canary가 아니다.

## AC-10F Schedule mutation evidence

- private Host binary staging의 token/content type/exact length/encoding/strict UTF-8/1 MiB 경계,
  content hash 저장, buffer zeroize와 request canary의 SQLite/RPC/Web 누출 0을 검증했다.
- create/update/activate/pause/archive typed RPC, paused-first create, paused-only update,
  incomplete composition activation·active update/archive 거절, policy snapshot 재검증을 통과했다.
- operation intent hash와 idempotency key로 lost-response, 후속 state transition, Host 재시작 후
  exact result replay를 유지하고 changed intent·incomplete operation을 `409`로 거절했다.
- same-origin 검사를 body parse/staging 전에 수행하고, caller-controlled binding/timestamp,
  query, unsupported/encoded/oversized body를 Host work 전에 거절했다. 직접 replay와 동시
  create/update race는 Registry recapture·staging 없이 authoritative result로 수렴했다.
- 수정에 원문을 보내지 않으면 기존 instruction/composition을 보존하고, 교체하면
  서버에서만 새 Registry/package binding을 캡처했다. active internal Project·active Work
  Thread·평가/publish package·canonical Agent 역할 요건을 fail closed로 검증했다.
- UI는 paused-first create/edit, state-correct activate(재개)/pause/archive, 확인·dirty-discard,
  `aria-describedby` validation, 409 초안 보존/authoritative refetch를 제공한다.
- focused Host/API/UI 검증 6 files / 73 tests와 Playwright desktop/768px/360px
  9 cases가 통과했다. AC-10F 당시 통합 기준선도 `npm run check`에서 secret scan, typecheck,
  Agent Host build, 전체 lint, Vitest 218 files / 1,493 tests, production build와 Host restart
  recovery를 통과했다. 이 AC-10F 당시 evidence에는 서버 trigger preview, 안전한
  Agent/model 요약, rebind, resume 전용 이력, Project/Thread lifecycle fence와 실제
  Provider 운영 결합 canary가 없었으므로 그 수치만으로 AC10-08/09 전체 완료를 뜻하지 않는다.

## AC-10G-1 request retention evidence

- restart 뒤에도 같은 stage lease를 검증하고 mutation 성공 뒤에만 소비하며, 실패 뒤 exact
  retry와 exact expiry boundary를 검증했다.
- active lease, 동일 blob을 공유하는 lease와 live Schedule reference, queued/running
  dispatch·execution job reference는 GC에서 보호하고, expired lease·1시간 grace를 지난
  미참조 blob·temporary file만 제거함을 검증했다.
- lease 검증부터 durable mutation까지 GC를 직렬화하고 lock 내부에서 DB reference를 다시
  읽어 stale snapshot 삭제가 없음을 검증했다. 서로 다른 DB namespace/owner 거절, live
  instance 직렬화, dead-process lock recovery와 restart sweep도 검증했다.
- unknown entry, 변조 lease, symlink/junction과 legacy blob 변조는 삭제 전에 fail closed하고,
  legacy root에서 DB-referenced blob만 새 namespace로 이관함을 검증했다.
- temporary 또는 expiresAt Thread의 composition capture는 Schedule staging 전에 `409`로
  거절한다. focused 회귀 7 files / 88 tests와 전체 `npm run check`의 secret scan, typecheck,
  Agent Host build, 전체 lint, Vitest 218 files / 1,505 tests, production build와 Host restart
  recovery가 통과했다.
- PID reuse 가용성, crash 뒤 operation-lock publish temporary hardlink 잔존, DB 이동·동일 경로 교체
  procedure는 비차단 P2다. summary/rebind/resume history와 실제 Provider 운영 결합
  canary도 이 slice의 완료 증거가 아니다.

## AC-10F-S3 Host trigger preview evidence

- Web은 strict UTF-8 16 KiB의 `{trigger}`만 same-origin `POST`로 전달하며 query, browser
  clock, instruction, Project/Thread, Agent/model, path와 credential 필드를 거절한다. 성공과
  오류 응답은 `no-store`이고 초기화·Host 오류는 고정 문구로만 반환해 서버 경로를 노출하지
  않는다.
- private `assistant.schedule.preview` RPC는 Host `now()`를 한 번 고정한 `evaluatedAt`과
  `nextRunAt`만 반환한다. recurrence의 strictly-after, DST gap skip, overlap earlier와 과거 또는
  Host 시각과 같은 one-off의 `nextRunAt` 생략을 검증했고 모든 application table의 논리
  snapshot이 호출 전후 동일했다.
- browser는 schema version과 canonical timestamp, exact key set을 검증한다. 초안 변경,
  out-of-order response, 저장·닫기·unmount는 generation/fingerprint와 AbortController로 이전
  요청을 폐기하고 15초 timeout을 둔다. 미리보기는 저장을 봉쇄하지 않으며 one-off 생성·변경의
  미래 여부는 Host mutation timestamp가 최종 판정한다.
- focused Vitest 5 files / 77 tests와 전체 Vitest 230 files / 1,616 tests 중
  229 files·1,613 tests 통과, 1 file·3 tests 의도된 skip을 확인했다. 같은 최종 트리의
  `npm run check`는 secret scan, typecheck, Agent Host build, full lint, production build와
  Host restart recovery까지 통과했다. Schedule
  Playwright 9 cases는 desktop/768px/360px에서 trigger-only 요청, 결과 표시·초안 변경 무효화,
  footer/overflow, keyboard/axe와 기존 목록·상세·장애 격리를 함께 통과했다.

## AC-10F-S4 고정 Agent/model 구성 요약 evidence

- 신규 composition v2는 exact authority assignment와 같은 순서로 Agent,
  Provider/Runtime, model 표시 이름을 캡처한다. 한 Registry snapshot에서 모든 ID와 revision,
  model owner를 정확히 대조하고 drift·owner 불일치·C0/C1·Unicode format 문자를 fail closed한다.
- v1 parse bytes와 기존 policy hash를 유지하며 기존 예약을 자동 변환하지 않는다. v2는 별도
  policy domain을 쓰고 표시 이름은 실행 권한 hash에서 제외한다. SQLite journal hash와
  v2 schema가 표시 snapshot 무결성을 지키며 v1/v2 모두 재시작 round-trip을 통과했다.
- S4에서 exact health negotiation의 Host version `0.4.4-ac10f-s4`, global RPC protocol v4를
  도입했다. S6의 history v2 계약 당시 Host version은 `0.4.5-ac10f-s6`, protocol은 v5이며
  v4 이하 envelope와 RPC 결과 형상이 다른 구형 Host/Web 조합은 Schedule 응답을 해석하기
  전에 health compatibility에서 거절한다. 현재 계약은 S7의 protocol v6/Host
  `0.4.7-ac10f-s7`/schema v10이다.
- Web 목록과 mutation 응답은 계속 compact하다. 상세 GET만 `available|legacy|missing`과
  Agent/owner/model 이름, revision, reasoning을 화이트리스트로 공개하며 내부 ID, package,
  catalog/digest, policy, request/blob와 path는 브라우저 응답과 DOM에 없다.
- 상세 응답을 받기 전에는 목록 row로 수정·상태 전이를 실행하지 않는다. mutation 성공 뒤
  상세를 재조회하고, 긴 이름과 legacy/missing 상태를 desktop/768px/360px에서 검증했다.
  통합 Vitest 13 files / 141 tests와 Schedule Playwright 9 cases가 통과했다.

## AC-10F-S5 명시적 구성 재고정 evidence

- 수정 dialog는 저장된 frozen composition을 기본 유지한다. 사용자가 `새 구성으로 다시 고정`을
  명시적으로 켠 경우에만 `bindingUpdate: { mode: "refresh", specialistRoles }`를 보내며,
  역할 0개를 차단하고 기존 v2 요약의 전문 역할을 canonical 순서로 초기화한다. legacy/missing은
  `researcher`로 안전하게 시작하되 자동 제출하지 않는다.
- Web route는 exact replay와 paused/version preflight 뒤에만 Registry/package와 scope를
  재캡처한다. composition-only refresh는 지시를 staging하지 않으며, active/stale/capture 실패는
  staging과 Host update 전에 종료한다. retain/refresh와 역할 집합은 operation intent hash에 묶인다.
- 성공 응답은 compact projection을 유지하고 상세 GET을 다시 읽어 새 캡처 시각과 안전한
  Agent/owner/model/revision 요약을 표시한다. 내부 ID, package/policy, request blob/hash와 원문은
  응답과 DOM에 노출하지 않는다. `409`에서는 이름·역할·재고정 선택 초안을 유지한다.
- focused Vitest 3 files / 45 tests와 Schedule Playwright desktop/768px/360px 9 cases에서
  기본 retain, 명시적 refresh payload,
  authoritative detail refetch, 갱신 요약, CAS 충돌 초안 보존과 keyboard/axe 회귀를 검증했다.
- S5 당시 트리의 `npm run check`에서 secret scan, typecheck, Agent Host build, full lint,
  Vitest 231 files / 1,635 tests(230 files·1,632 tests 통과, 1 file·3 tests skip), production build와
  Host restart recovery(protocol v4/schema v9)가 통과했다.

## AC-10F-S6 pause→resume provenance evidence

- durable DB schema v9와 기존 `assistant.schedule.activated` outbox payload는 변경하지 않는다.
  Host history read는 page query 1회와 SQLite materialized/window set query 1회로 immutable event
  sequence의 활성화 회차와 직전 활성화 이후 경계를 계산한다. 활성화 개수마다 global outbox를
  다시 scan하지 않는다. 최초 활성화는 exact `startedFromVersion`, 재개는 exact
  `resumedFromVersion`, pause 원인·버전·시각을 포함한다.
- aggregate version만 lifecycle 순서의 authority다. Windows/NTP clock이 pause 뒤 역행해도 정상
  재개를 거절하지 않으며 timestamp는 형식과 표시 provenance로만 사용한다. 최신 activation까지
  모든 이전 segment와 aggregate version `1..N` 연속성·유일성도 누적 검증한다. 경계가 없거나,
  pause payload가 손상됐거나, 한 구간에 pause가 중복되거나 pause 뒤 archive 같은 불가능한 event가
  있으면 그 pause가 이전 page에 있어도 fail closed한다.
- Web/API는 provenance를 명시적으로 화이트리스트하며 request/blob, Agent/model 내부 ID,
  queue/outbox 식별자를 공개하지 않는다. 브라우저는 페이지 순서로 회차를 추론하지 않고 각
  entry의 Host-owned provenance만 렌더링한다.
- UI는 `처음 활성화`와 `일정 재개`, 회차, exact source/pause version, pause 원인과 다음 실행을
  desktop/768px/360px에서 표시한다. replay는 event를 늘리지 않고, 페이지 밖 pause 경계와
  재시작 뒤에도 같은 결과를 반환한다.
- global RPC protocol은 v5, Host version은 `0.4.5-ac10f-s6`, DB schema는 v9다. launcher와
  restart canary도 exact Host version을 확인하므로 protocol/schema만 같은 stale build를 거절한다.
  구형 v4 request/response/health는 fail closed하며 기존 DB event는 migration 없이 read-time에
  결정적으로 v2 entry로 투영된다. pre-S6-compatible schema9 fixture는 history/replay read 전후
  DB bytes와 migration/aggregate/outbox/command rows가 동일하고 legacy v4 projection도 유지됐다.
- 512개 unrelated outbox와 20회 활성화에서 outbox set read가 정확히 2회임을 포함한 통합
  Vitest 13 files / 163 tests와 Schedule Playwright desktop/768px/360px 9 cases가 통과했다.
  schema v9에는 Schedule identity 선두 index가 없어 set query가 global outbox를 한 번 scan하는
  P2와, limit과 무관하게 전체 activation segment를 내부 DB 결과로 materialize하는 P2가 남는다.
  운영 전에 bounded summary/requested-row query, 별도 schema migration과 query-plan/row-count
  canary로 제거한다.
  같은 S6 최종 트리의 `npm run check`는 secret scan, typecheck, Agent Host build, full lint,
  Vitest 231 files / 1,661 tests 중 230 files·1,658 tests 통과와 1 file·3 tests 의도된 skip,
  production build, exact Host v5/schema v9 restart recovery를 통과했다.
  보관 복원과 실제 Provider 운영 결합 canary는 이 evidence에 포함되지 않는다.

## AC-10G-2 lifecycle fence evidence

- Host scope journal의 restart-persistent prepare/commit/abort exact replay, target mismatch pending,
  Project/Thread overlapping fence 차단과 500건을 넘는 pending keyset paging을 검증했다.
- active/paused Schedule과 queued/running dispatch·execution job이 lifecycle mutation을 차단하고,
  legacy/missing/stale scope commitment의 due dispatch가 queue job 0건과
  `paused`/`scope-blocked`로 수렴함을 검증했다.
- Schedule create/update/activate의 generation/hash capture, scope prepare와 Schedule mutation의
  transaction ordering, lost Store·Host response와 exact source/target recovery를 집중 검증했다.
- Project/Thread/workspace same-origin route는 bounded strict JSON, original Store CAS,
  content-free Host commitment, fixed no-store 오류와 deterministic workspace replay를 검증했다.
  client ledger는 network/5xx ambiguity에서 operation UUID와 최초 CAS를 유지하고 확정된
  응답에서만 폐기한다.
- startup pending recovery가 expired temporary Thread purge보다 먼저 실행되고, exact Store
  source/target만 abort/commit하며 Host 장애·active Runtime Chat·active Work·CAS race에서는
  purge하지 않음을 검증했다.
- 전체 `npm run check`에서 secret scan, typecheck, Agent Host build, 전체 lint,
  Vitest 228 files / 1,594 tests(227 files·1,591 tests 통과, 1 file·3 tests skip),
  production build와 Host restart recovery가 통과했다.
- 이 evidence는 loopback 단일 Web process의 durable lifecycle slice에 한정된다. 실제 Provider
  결합, clock/budget/secret/accessibility 장기 canary와 multi-Web-process 직렬화는 통과했다고
  주장하지 않는다.

## AC-10G-3 bounded history·offline migration evidence

- schema v10 partial index의 exact SQL, migration checksum/fingerprint와 required object를 고정했다.
  global RPC protocol v5는 유지하고 exact Host version을 `0.4.6-ac10g3`, DB schema를 v10으로
  올려 launcher와 restart health negotiation이 stale Host 또는 v9 DB를 fail closed한다.
- 600 activation segment fixture에서 head와 cursor 각각 `limit=1`을 조회했을 때 provenance DB
  결과는 summary 1행 + 요청 activation detail 1행, 총 2행이었다. 동시에 600개 segment와
  aggregate version 1,200까지의 누적 integrity 검증은 유지했다.
- unrelated outbox 100,000건을 넣고 실제 production head/cursor/provenance SQL을 캡처해
  `EXPLAIN QUERY PLAN`을 수행했다. 세 query 모두
  `outbox_events_assistant_schedule_history_v10`의 `SEARCH`를 사용했고
  `outbox_events` 또는 event alias의 global `SCAN`은 0이었다.
- exact offline v9→v10 upgrade와 unchanged v10→byte-exact v9 rollback을 격리 fixture에서
  검증했다. sidecar/live writer/hard link/dangling link/receipt·backup·displaced path collision,
  post-write rollback과 schema fingerprint drift를 거절하며, owned no-replace publication race에서
  외부 파일을 덮어쓰거나 삭제하지 않음을 확인했다. upgrade/rollback의 단계별 orderly failure는
  재실행으로 수렴한다.
- 이 evidence는 실제 사용자 DB migration, process hard-kill 뒤 stale lock/link-gap 자동 복구,
  S7 보관 복원 또는 실제 Provider 예약 Work canary를 포함하지 않는다. S7은 아래의 별도
  protocol v6/Host `0.4.7-ac10f-s7` evidence로 판정한다.

## AC-10F-S7 보관 복원 evidence

- archived Schedule이 current Project/Thread scope를 서버에서 다시 캡처하고 `paused`로만
  복원됨을 검증했다. trigger/request/frozen composition/last dispatch metadata는 그대로이고
  `nextRunAt`, dispatch queue와 execution queue 생성은 0건이다.
- strict Web body가 `operationId + expectedVersion` 외 timestamp, scope identity/hash,
  `nextRunAt`, unknown field를 거절하고 cross-site/query/malformed/oversized 요청이 Host/Store
  work 전에 종료됨을 검증했다. missing/ineligible scope 오류는 내부 Project/Thread identity를
  반환하지 않는다.
- 완료 전이 replay를 scope recapture보다 먼저 확인하고, first-miss 뒤 concurrent completion의
  두 번째 replay, Host restart와 actual temporary SQLite AgentHostServer client round-trip에서도
  같은 `paused` 결과와 durable `restored` event 1건으로 수렴함을 확인했다.
- history schema v3의 `restored` public action과 activation provenance v2
  `archive-restore`를 검증했다. 여러 archive/restore cycle, restore 전 activation 0회,
  page 밖 경계, aggregate version 전 구간에서 complete pair/순서/유일성을 누적 검증하고
  누락·중복·역전·손상 payload를 generic integrity error로 거절했다.
- focused API/server 검증 6 files / 67 tests, Host/runtime 4 files / 98 tests(실제 임시 DB
  AgentHostServer restore client round-trip 포함)와 UI state 9 tests가 통과했다. Schedule E2E
  9건과 강화된 restore desktop/768px/360px 시나리오도 통과했다. 강화 전체 실행 중 복원과
  무관한 모바일 Host 장애 격리 시나리오가 한 번 timeout됐으나 같은 빌드의 단독 재실행은
  통과했다.
- 현재 트리의 `npm run check`는 secret scan, typecheck, Agent Host build, full lint,
  Vitest 235 files / 1,712 tests 중 234 files·1,709 tests 통과(1 file·3 tests 의도된 skip),
  Next.js production build와 exact Host `0.4.7-ac10f-s7`/protocol v6/schema v10 restart
  recovery까지 통과했다. 이 결과는 실제 Provider scheduled Work, process hard-kill
  stale lock/link-gap, approval/native/closed-page 알림 또는 장기
  clock/budget/secret/accessibility canary를 통과했다는 주장이 아니다.

## Rollback

AC-10A~E, AC-10F notification/Schedule read model/mutation Web과 AC-10G-1 retention,
AC-10G-2 lifecycle fence slice 자체는 기존 `aggregate_states`, `durable_commands`,
`outbox_events`, `queue_jobs`를 사용한다. AC-10G-3는 schema v10 migration manifest와
Schedule history partial index를 추가하므로 v9-only Host로 코드만 되돌려 같은 DB를 열지 않는다.
Host를 멈춘 뒤 exact upgrade receipt와 backup을 검증하는 `npm run rollback:agent-host:v10`을
먼저 사용해야 하며, migration 이후 write가 있으면 rollback을 거절하고 v9/v10 image를 모두
보존한다. 실제 hard-kill 뒤 stale lock/link-gap은 자동 복구됐다고 간주하지 않고 별도 복구
절차가 고정될 때까지 수동 삭제·재작성하지 않는다. 미지원
`assistant.schedule.dispatch` 및 notification delivery job은 generic worker가 claim하지
않는다. AC-10E 코드를 rollback하면 notification aggregate/outbox와 browser/desktop job은
삭제하거나 성공으로 위장하지 않고 inert durable record로 남겨야 한다.
mutation rollback은 이미 생성된 Schedule aggregate/history를 삭제하지 않고 read-only로
남겨야 한다. AC-10G-1 rollback도 DB namespace의 blob·lease를 삭제하거나 이전 shared root로
자동 회귀하지 않는다. 구 코드로 돌아가야 한다면 namespaced sidecar를 이해하는 compatibility
adapter 또는 검증된 backup restore가 먼저 필요하다. DB 이동·동일 경로 교체의 namespace
이관/복원 절차가 고정되기 전에는 sidecar directory를 수동 이동·병합하지 않는다.
AC-10G-2 rollback은 pending scope aggregate나 operation history를 삭제하지 않는다. lifecycle
write route를 이전 코드로 되돌리기 전에 pending recovery를 끝내고, 기존 Schedule의
scope commitment를 이해하는 read/dispatch compatibility를 유지해야 한다.
S7 rollback은 `assistant.schedule.restored`, history schema v3와 archive-restore provenance v2를
삭제하거나 기존 aggregate를 다시 archive 상태로 쓰지 않는다. protocol v6/Host
`0.4.7-ac10f-s7`에서 S7 이전 Web/Host로 되돌리려면 이 durable event를 이해하는 compatibility
reader를 유지하고 restore mutation UI/API만 비활성화해야 한다. DB schema는 계속 v10이다.
composition v2 Schedule이 한 번이라도 기록된 뒤에는 v1-only Host를 같은 DB에 바로 기동하지
않는다. v2를 이해하는 compatibility reader를 유지하거나 v2 생성 전 검증 backup으로
복원해야 하며, rollback을 위해 기존 aggregate를 임의 재작성하지 않는다.
