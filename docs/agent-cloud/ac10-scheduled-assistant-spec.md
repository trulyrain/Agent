# AC-10 Scheduled Assistant 실행 규격

상태: **AC-10A~F와 AC-10G-1~G-13 loopback 운영 gate 구현. Windows desktop 실표시, 실제 Provider 3-call, 90일 운영 canary, DB lineage lease/adoption/quarantine와 public/internal/confidential policy-bound Schedule green. CurrentUser DPAPI 기반 AgentCloud/알림 로그온 작업 설치·preflight green. machine service와 AC-07 실제 원격 canary 보류**
작성 기준일: 2026-08-09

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
  `researcher|coder|tester|architect|analyst` 중 최소 1개다. legacy `research`와 임의 역할은 fail closed한다.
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
- custom Web server가 listener를 연 직후 loopback `/api/health` self-probe를 완료해야만
  ready를 선언한다. 이 probe가 첫 browser/API 요청과 무관하게 AriRuntime과 worker를
  초기화하며, 실패 body는 로그에 투영하지 않고 서버를 닫아 fail closed한다.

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
  defer code/delay는 서버가 고정한다. desktop 활성화는 서명된 최신 user-session consumer
  heartbeat와 살아 있는 PID가 확인될 때만 받는다.
- Settings의 알림 정책은 기존 Ari JSON과 분리된 Host 정책으로 저장한다. browser permission
  prompt는 명시적인 사용자 버튼에서만 호출하며, permission 승인 전 channel enable을
  차단한다. launcher-owned Windows consumer가 살아 있으면 desktop 채널을 제공하고, 그렇지
  않으면 capability를 fail closed한다. 원격 Web Push는 계속 사용 불가다.
- Inbox는 기존 live Run 항목을 유지하면서 Host ledger의 unread/read/archived 항목과 cursor
  더 보기를 결합한다. ledger 장애가 Chat/Work bootstrap 또는 기존 승인 Inbox를 차단하지
  않으며, item을 열 때 exact Project/Thread/Run으로 이동하고 version-fenced read를 기록한다.
- page-open consumer는 exact loopback·visible document·이미 granted permission에서만 claim한다.
  content-free 고정 문구와 stable notification tag를 사용하고 표시 성공 뒤에만 ACK한다.
  표시 실패만 고정 defer하며 표시 뒤 ACK 응답 유실은 defer하지 않는다. ACK/defer는 browser
  operation UUID에서 파생한 Host durable command에 exact payload를 결합하고 같은 HTTP body로
  한 번 재시도한다. 첫 응답만 유실된 경우 notification/queue 전이를 중복 적용하지 않고 저장된
  결과를 재생한다.
- 일반 Work의 approval gate notification producer는 durable orchestration Run이 exact
  Project/Thread scope에서 `awaiting-approval`임을 Host가 재검증한 뒤 기록한다. Windows desktop
  채널은 Ari 서버와 로그인 사용자 세션 소비자가 실행 중이면 브라우저 페이지를 닫아도 동작한다.
  원격 Web Push는 subscription/VAPID 및 AC-07 원격 보안 gate 없이는 지원하지 않는다.
- schema v11 notification list는 created/state/project/project+state 필터 조합별 partial
  expression index를 사용한다. unrelated aggregate는 인덱스에 들어가지 않으며 목록 SQL은
  caller 입력을 SQL 식별자로 사용하지 않고 서버가 선택한 네 exact index 중 하나만 사용한다.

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
  평가·publish된 Main 1개, Verifier 1개,
  `researcher|coder|tester|architect|analyst` 전문 Agent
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

### AC-10G-4 notification index와 delivery replay

- schema v11은 `assistant-notification` aggregate에만 적용되는 created/state/project/
  project+state 네 partial expression index를 추가한다. 목록 SQL은 실제 filter 조합에 대응하는
  서버 고정 index를 사용하고 keyset cursor와 기존 public projection을 그대로 유지한다.
- v10→v11은 Host가 정지된 상태에서만 `npm run upgrade:agent-host:v11`로 실행한다. DDL과
  migration manifest insert는 한 exclusive SQLite transaction이며 sidecar·hard-link·손상 manifest를
  fail closed한다. index-only migration이므로 v11→v10 rollback은 post-upgrade durable data를
  삭제하지 않고 네 index와 migration row만 한 transaction에서 제거한다.
- browser delivery ACK/defer는 operation UUID에서 파생한 idempotency key와 exact claim tuple을
  Host `durable_commands`에 함께 기록한다. Web은 같은 body로 한 번만 재시도하며 첫 응답 유실 뒤
  queue/notification 전이를 두 번 적용하지 않는다. 표시가 성공한 뒤에는 defer하지 않는 기존
  privacy/중복 억제 의미를 유지한다.
- AC-10G-4 당시 exact health 계약은 protocol v7, Host `0.4.8-ac10g4`, DB schema v11이었다. schema v10
  Host를 자동으로 열거나 online migration하지 않는다.

### AC-10G-5 Work 승인 알림과 stale maintenance lock 복구

- 일반 Work plan이 durable `awaiting-approval`로 전이된 뒤에만 Host RPC가 exact Project,
  Thread, Run과 current plan revision을 재검증한다. 알림 source에는 원문·plan 내용·내부 policy를
  넣지 않고 opaque Run reference와 scope 및 revision만 저장한다.
- `approval-required` notification aggregate, outbox event와 활성 채널 delivery job은 하나의
  SQLite transaction이다. operation UUID 기반 RPC durable command와 deterministic Run/revision
  notification ID가 응답 유실·중복 호출을 exact replay하며, 알림 Host 장애는 Work를 실패시키거나
  approval gate를 우회하지 않는다.
- offline maintenance lock은 regular single-link marker, exact schema/kind/PID/UUID/timestamp,
  descriptor/path identity와 작업 대상 identity를 검증하고 소유 PID 부재를 두 번 확인한 경우에만
  다음 획득에서 자동 회수한다. live·변조·권한 불명·identity 변경 evidence는 삭제하지 않는다.
- 현재 exact health 계약은 protocol v8, Host `0.4.9-ac10g5`, DB schema v11이다. 이 변경은
  schema migration을 추가하지 않지만 v7 Web/Host와 혼합하지 않는다.

### AC-10G-6 다중 Web 프로세스 Schedule 복구 직렬화

- pending scope startup recovery는 browser나 Web process 메모리가 아니라 Host SQLite의 고정
  recovery lease를 먼저 획득한다. lease 이름과 60초 TTL은 Host가 소유하며 caller는 UUID owner와
  current epoch만 전달한다. 동일 owner의 begin 재시도는 expiry를 연장하지 않고 같은 fence를 반환한다.
- `assistant.schedule.scope.prepare`는 durable command·aggregate·outbox를 쓰는 동일 immediate
  transaction 안에서 active recovery lease를 확인한다. 따라서 다른 Web process가 복구 중이면 새
  prepare는 content-free `503 assistant_schedule_scope_recovery_active`로 종료되고 journal은 생기지 않는다.
- recovery는 page 전후로 epoch를 갱신하며 마지막 scan 뒤에도 fence를 재검증한다. 중간 만료나
  takeover가 발생하면 성공으로 보고하지 않고 `recovery_fence_lost`로 fail closed한다. 종료 RPC는
  exact owner+epoch만 해제하며 crash-left lease는 TTL 뒤 더 높은 epoch로만 takeover한다.
- 현재 exact health 계약은 protocol v9, Host `0.4.10-ac10g6`, DB schema v11이다. schema migration은
  없지만 protocol v8 Web/Host와 혼합하지 않는다.

### AC-10G-7A v10 rollback canonical-path gap 제거

- v10→v9 backup restore는 원본 DB의 검증된 displaced hard-link를 먼저 만든 뒤, restore image를
  기존 canonical DB 경로 위로 한 번의 `rename`으로 교체한다. 과거의 canonical unlink와 restore
  hard-link publish 사이 빈 경로는 더 이상 만들지 않는다.
- atomic replacement 뒤 검증/commit이 실패하면 displaced 원본을 canonical 경로 위로 다시 한 번
  atomic rename한다. 교체 전·후 injected failure 테스트에서 canonical 경로가 계속 존재하고 원본과
  restore bytes가 뒤섞이지 않으며 다음 rollback이 정상 수렴함을 검증했다.
- 이 slice는 protocol/schema를 바꾸지 않아 exact health 계약은 protocol v9, Host
  `0.4.10-ac10g6`, DB schema v11을 유지한다. 프로세스가 displaced hard-link 생성 직후 종료되어
  남긴 alias의 자동 식별·정리는 아직 보류하며 임의 삭제하지 않는다.

### AC-10G-7B crash-left displaced alias 복구

- replacement claim은 hard-link 생성 전에 lock owner token, owner PID, canonical/candidate/alias
  basename과 원본·candidate file identity를 별도 single-link marker에 fsync한다. caller path나 이름
  pattern만으로 alias 소유권을 추정하지 않는다.
- 다음 lock 획득은 owner PID 부재를 두 번 확인하고 lock/marker owner가 일치하며, 교체 전 상태
  `(resource=original nlink2, alias=original, candidate=exact)` 또는 교체 후 상태
  `(resource=candidate, alias=original, candidate=absent)`인 경우에만 exact descriptor/path identity로
  alias·candidate·marker를 제거한다. canonical DB 경로는 삭제하지 않는다.
- 교체 전/후 process-death fixture에서 canonical bytes 보존과 artifact 0을 검증했다. marker basename
  변조 fixture는 원본·alias·candidate·marker 모두 보존하고 fail closed한다. 기존 one-shot claim
  tombstone과 live-owner 차단 의미도 유지한다.
- schema v1의 기존 marker는 호환성을 위해 PID 부재만 보수적으로 판정한다. 새 Windows marker는
  schema v2로 Broker-authenticated client receipt의 process creation FILETIME을 함께 기록한다.

### AC-10G-7C PID 재사용 방어

- trusted addon을 로드할 수 있는 Windows Host/오프라인 프로세스의 새 maintenance/writer/replacement
  marker는 `PID + process creation FILETIME`을 한 소유자 identity로 고정한다. 설치된 hash/ABI 검증 Runtime Broker addon의 authenticated probe receipt로
  현재 identity를 발급하고 `OpenProcess/GetProcessTimes` 기반 exact 비교를 사용한다.
- 같은 숫자 PID가 살아 있어도 creation time이 다르면 이전 소유자는 종료된 것으로 판정한다. exact
  identity가 살아 있거나 addon/권한/조회가 실패하면 marker와 파일을 보존하고 fail closed한다.
- 설치된 Broker canary에서 exact identity `true`, 같은 PID·다른 creation time `false`를 확인했다.
  PowerShell, PATH 검색, WMI 문자열은 이 보안 판정 경계에 사용하지 않는다.
- Next Web 번들처럼 native addon을 로드할 수 없는 shared Web writer는 새 schema v1 marker를
  사용해 기존 보수적 semantics를 유지한다. 이미 존재하는 schema v2 marker의 복구는 addon 조회가
  실패하면 절대 PID-only로 낮추지 않고 fail closed한다.

### AC-10G-8A DB lineage request namespace

- request sidecar namespace는 DB 경로 해시만이 아니라 DB 내부의 immutable UUID lineage aggregate에서
  파생한다. DB 파일을 이동해도 namespace가 유지되며 같은 경로에 새 DB가 생기면 새 lineage와 별도
  namespace를 사용한다.
- 기존 path-hash namespace는 exact owner marker를 검증한 read-only migration source로만 사용한다.
  현재 DB가 참조하는 blob만 hash/size/strict UTF-8 검증 후 새 namespace에 복사하고 원본 namespace,
  lease와 미참조 blob은 이동·병합·삭제하지 않는다.
- 새 코드를 한 번도 실행하지 않은 DB의 cross-volume 이동과 DB 복제본 동시 실행은 자동 추정하지
  않으며 별도 운영 migration/copy fence 전까지 fail-closed/manual 범위다.

### AC-10G-8B page-independent Windows desktop delivery

- Web page 없이 실행 가능한 desktop consumer의 Host claim → native display → ACK/defer 순서를 고정했다.
  native adapter에는 prompt, Provider credential, model output, filesystem path와 raw Project/Thread ID를
  보내지 않고 kind/outcome 및 고정 한국어 문구와 hashed replacement ID만 전달한다.
- display receipt가 exact replacement ID를 확인한 뒤에만 ACK한다. 표시 실패/receipt mismatch는 content-free
  failure code로 defer하며, 동일 job+attempt의 ACK/defer idempotency key는 결정론적으로 재생성한다.
- `start-agent-cloud.ps1`은 Agent Host 준비 뒤 로그인된 사용자 세션에 전용 consumer를 띄운다.
  consumer는 Host token을 환경으로만 받고 명령행·status file·로그에는 쓰지 않는다. HMAC status
  heartbeat, 15초 freshness, live PID와 launcher parent PID를 검증하며 launcher 종료 시 스스로 끝난다.
- 실제 adapter는 고정된 세 한국어 title/body만 허용하는 Windows user-session balloon을 표시한다.
  격리 SQLite canary에서 browser channel disabled, native display receipt, desktop `delivered`와 ACK가
  통과했다. 이것은 Ari 서버가 중지된 뒤에도 독립 실행되는 OS 서비스나 원격 Web Push를 의미하지 않는다.

### AC-10G-8C 실제 Provider Scheduled Work canary preflight

- `npm run preflight:schedules:provider-canary`는 격리된 `.ari-build/scheduled-provider-canary` root,
  명시적 Provider/model, `I_ACCEPT_THREE_REAL_PROVIDER_CALLS`, 최대 3회 호출, durable settlement와 usage
  telemetry 요구를 검사한다. preflight 자체의 실제 Provider 호출은 항상 0이다.
- `npm run test:schedules:provider-canary` 실행기를 연결했다. 전용 Ari store/workspace와 고정 read-only
  objective를 사용하고 Researcher→Verifier→Main Agent binding(Provider call role은
  researcher→verifier→synthesizer), 3-call upper bound, schedule claim/read/ACK,
  terminal projection과 measured usage를 함께 검증한다. normal test에서는 명시적으로 skip된다.
- 2026-08-09 수정 후 승인 재실행은 Codex `gpt-5.6-terra/low`를 정확히 3회 호출했다. Agent binding은
  Researcher→Verifier→Main, Provider role은 researcher→verifier→synthesizer였고 schedule claim/ACK,
  defer 0, completed projection이 통과했다. usage는 `cli_reported` input 41,711 / output 141 /
  total 41,852이며 green canary로 종료됐다.

### AC-10G-9 clock·budget·secret·accessibility 운영 canary

- `npm run test:schedules:operational-canary`는 실제 Provider를 호출하지 않는 격리 canary다. 고정된
  가속 Host 시각으로 daily Schedule 90회를 진행하면서 매 occurrence마다 만료 lease takeover와
  backward pre-due probe를 수행하고, 15회마다 DB를 close/reopen한다. 한 번은 7일 long-offline jump를
  적용하되 `run-once`가 backlog를 반복 생성하지 않는지 확인한다.
- 결과는 exact dispatch job 90건, job ID 중복 0, stale/before-due dispatch 0이었다. 내부 DB lineage
  namespace는 5회의 restart 뒤에도 동일했다.
- 별도 durable orchestration fixture에서 100 microusd를 예약·정산한 exact budget boundary 뒤 두 번째
  Agent attempt를 시도해 Host transaction의 `budget_exhausted`와 attempt 추가 0을 확인했다.
- write-only request canary 원문은 content-addressed sidecar에서만 복구됐다. SQLite bytes와 Schedule public
  projection에는 원문이 0건이었고 secret scan도 통과했다.
- 집중 Vitest 6 files / 77 tests와 notification/Schedule Playwright 12/12가 desktop/768px/360px에서
  통과했다. 전체 `npm run check`는 243 files / 1,759 tests 중 241 files·1,755 tests 통과,
  2 files·4 tests 의도된 skip, production build와 Host restart recovery까지 통과했다.
- 이 gate의 실제 Provider 호출과 token 사용량은 0이다. 실제 Provider usage evidence는 G-8C의
  `cli_reported` 41,852 tokens를 그대로 사용하며 Agent별 token 분해를 추정하지 않는다.

### AC-10G-10 DB lineage machine-local live lease

- Agent Host는 DB 내부 immutable UUID에서 파생된 namespace로 사용자 계정의 고정 전역 lease root에
  process-bound execution lease를 만든다. DB 현재 경로는 lease key에 포함하지 않으므로 volume이나
  디렉터리를 바꾸거나 DB bytes를 복제해도 lineage가 같으면 같은 lease를 경쟁한다.
- lease는 loopback listener가 503-only인 시작 구간에서 Runtime/Schedule recovery보다 먼저 획득하고,
  Runtime·terminal·scheduler가 모두 drain된 뒤 listener 종료 전에만 해제한다. 같은 lineage의 두 번째
  Host는 `database_lineage_in_use` 503으로 fail closed하며 작업·Provider를 시작하지 않는다.
- 정상 종료 뒤 다른 경로의 복제본이 인계받을 수 있다. hard-kill marker는 exact PID/process creation
  identity와 marker file identity가 검증되고 소유자 부재가 증명될 때만 다음 획득에서 회수한다.
  변조·불명확 evidence는 보존하고 실행을 거절한다.
- `npm run test:agent-host:lineage-lease`는 same-process 직렬화, hard-kill stale recovery,
  서로 다른 두 path root의 복제 DB 동시 시작 차단과 정상 종료 후 takeover, 잘못된 root/namespace
  사전 거절을 검증한다. 집중 2 files / 20 tests가 통과했다.
- 같은 최종 트리의 전체 `npm run check`는 secret scan, typecheck, Host build, 전체 lint,
  Vitest 244 files / 1,763 tests 중 242 files·1,759 tests 통과(2 files·4 tests 의도된 skip),
  production build와 exact Host `0.4.11-ac10g10`/protocol v9/schema v11 restart recovery까지
  통과했다.
- lineage UUID가 발급되기 전에 복제한 pre-G8 DB를 각각 처음 실행해 이미 서로 다른 UUID가 된 경우는
  bytes만으로 원래 공통 조상을 자동 추론하지 않는다. 이 경우 운영자가 한 canonical DB를 선택해야 한다.

### AC-10G-11 explicit offline lineage adoption

- `npm run preflight:agent-host:lineage-adoption`은 `ARI_LINEAGE_CANONICAL_DB`,
  `ARI_LINEAGE_CANDIDATE_DB`, `ARI_LINEAGE_CANDIDATE_REQUEST_DIR`의 절대 local path만 받는다.
  request root는 candidate DB와 같은 디렉터리의 고정 `assistant-schedules`여야 한다.
- 두 DB를 canonical path 순서로 offline-lock하고 current schema, regular/single-link, SQLite sidecar 0을
  검사한다. 원본 WAL DB를 readonly로 열어 sidecar를 만들지 않도록 임시 snapshot만 읽는다.
- candidate에 Schedule aggregate가 0건이고 이전 request namespace가 없거나 exact owner marker 하나만
  있을 때만 path-free SHA-256 confirmation token을 반환한다. request bytes나 Schedule이 있으면 자동
  병합·삭제 없이 거절한다.
- exact token을 `ARI_LINEAGE_ADOPTION_CONFIRMATION`에 설정한 뒤
  `npm run adopt:agent-host:lineage`를 실행해야 한다. candidate identity와 content-free adoption audit를
  한 exclusive transaction으로 기록하며 응답 유실 뒤 같은 token 재실행은 같은 receipt로 수렴한다.
- G-10/G-11 집중 2 files / 10 tests에서 성공 adoption, durable audit, replay, stale confirmation,
  Schedule/request-byte 거절, identity 없는 canonical, path-free CLI 출력을 검증했다. 실제 사용자 DB에는
  실행하지 않았다.
- 같은 최종 트리의 전체 `npm run check`는 Vitest 245 files / 1,769 tests 중 243 files·1,765 tests
  통과(2 files·4 tests 의도된 skip), production build와 exact Host `0.4.11-ac10g10`/protocol v9/
  schema v11 Gateway restart recovery까지 통과했다.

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
- S7 도입 당시 코드 계약은 global RPC protocol v6, Host `0.4.7-ac10f-s7`, DB schema v10이었다.
  protocol v5/Host `0.4.6-ac10g3`은 AC-10G-3 당시 schema v10 migration evidence로만
  보존하며 현재 Web/Host 조합은 health negotiation에서 이를 거절한다.

## AC-10G-4 evidence

- browser ACK/defer exact replay의 Host RPC·same-origin API·컴포넌트 집중 검증과 동일 body
  재시도, changed payload idempotency fence를 검증했다.
- v10→v11 upgrade, v11→v10 data-preserving rollback, injected DDL rollback, repeat receipt,
  active sidecar와 hard-linked DB 거절을 검증했다.
- unrelated aggregate 100,000건을 포함한 실제 SQLite query plan에서 created/state/project/
  project+state 네 목록 조합이 각각 schema-v11 partial index를 사용하고 임시 B-tree 정렬은 0이었다.
- 현재 전체 gate는 Vitest 238 files / 1,729 tests 중 237 files·1,726 tests 통과,
  1 file·3 tests 의도된 skip, production build와 exact Host `0.4.8-ac10g4`/protocol v7/
  schema v11 restart recovery를 통과했다. notification/Schedule Playwright 12/12도
  desktop/768px/360px에서 통과했다.
- 실제 사용자 DB migration과 실제 Provider 예약 Work 호출은 이 evidence에 포함하지 않는다.

## AC-10G-5 evidence

- 실제 자식 process가 exact maintenance marker를 소유하는 동안 획득을 거절하고, process 강제
  종료 뒤 다음 획득에서 자동 회수하며 원본 bytes와 디렉터리 잔재 0을 확인했다. malformed marker는
  삭제하지 않고 fail closed한다. lock·v10/v11/coordinated upgrade 회귀 73/73도 통과했다.
- durable Work Run의 awaiting-approval 외 상태와 scope mismatch는 알림 생성 전에 거절한다.
  정상 Run은 content-free approval notification과 browser delivery를 원자 생성하며 같은 operation
  response와 새 operation replay가 notification 1건으로 수렴한다. 알림 실패 격리까지 포함한
  notification/protocol/orchestrator 집중 검증 109/109가 통과했다.
- 현재 전체 gate는 Vitest 238 files / 1,733 tests 중 237 files·1,730 tests 통과,
  1 file·3 tests 의도된 skip, production build와 exact Host `0.4.9-ac10g5`/protocol v8/
  schema v11 restart recovery를 통과했다. notification/Schedule Playwright 12/12도
  desktop/768px/360px에서 통과했다.
- 실제 Provider 예약 Work, hard-link 교체 link-gap, PID reuse 가용성, native/closed-page delivery와
  장기 clock/budget/secret/accessibility canary는 이 evidence에 포함하지 않는다.

## AC-10G-12 divergent lineage quarantine evidence

- adoption 대상이 아닌 Schedule 또는 request bytes 보유 candidate는 두 DB의 offline maintenance
  lock, current schema, single-link regular file, sidecar 0과 exact request owner marker를 확인한다.
- preflight는 request 원문을 읽거나 반환하지 않고 Schedule 수, regular request file 수와 총 bytes만
  반환한다. symlink/junction, hard-link, owner 불일치와 100,000개 초과 inventory는 fail closed한다.
- path-free confirmation token을 명시적으로 다시 제출해야 candidate DB에 `quarantined` durable audit를
  한 transaction으로 기록한다. 같은 token의 lost-response replay는 exact receipt로 수렴한다.
- 격리된 DB는 `AgentHostService` recovery와 listener bind 전에
  `database_lineage_quarantined` 503으로 차단된다. 원본 Schedule/request bytes는 변경·병합·삭제하지 않는다.
- G12/G13/lineage 집중 검증은 8 files / 62 tests를 통과했다. 최종 전체 gate는 247 files /
  1,784 tests 중 245 files·1,780 tests 통과, 2 files·4 tests 의도된 skip이며 production build,
  exact Host restart와 notification/Schedule Playwright 12/12도 green이다. Host 실행 계약 변경으로
  exact version은 `0.4.12-ac10g12`, protocol v9, schema v11이다.

## AC-10G-13 Project sensitivity policy evidence

- 신규 composition v3는 `public|internal|confidential` Project 민감도를 exact frozen policy에 넣고
  v3 authority domain hash로 보호한다. 표시 이름은 기존처럼 권한 hash에서 제외한다.
- 생성/재고정은 현재 Project 민감도를 모든 Main/specialist/verifier 모델 해석에 전달한다.
  Provider/Runtime `maxSensitivity`가 부족하거나 평가·publish된 package binding이 없으면 생성 전에
  fail closed한다.
- Project scope commitment는 세 등급 모두 active이면 eligible이지만 민감도 자체가 hash에 포함된다.
  따라서 예약 이후 등급 변경은 scope mismatch가 되며, 실행 worker도 frozen composition과 현재
  Project 등급을 다시 대조한다.
- Host durable task graph의 specialist/verifier/synthesizer `privacy_class`는 composition v3의 exact
  민감도를 사용한다. legacy composition v1/v2는 당시 지원 범위였던 `internal`로만 해석한다.

## 현재 지원 범위 밖 기능

- Windows 로그온 전에도 실행되는 machine service와 원격 Web Push. 현재 독립 경계는
  CurrentUser DPAPI를 사용하는 로그온 작업이며 사용자가 로그오프하면 종료된다.
- Schedule 또는 request bytes가 이미 존재하는 divergent DB clone의 자동 병합(대신 G-12 read-only inventory와 영구 실행 격리를 지원)
- AC-07 실제 원격 장치에서 Schedule 생성·승인·알림을 수행하는 canary

loopback 범위에서는 G-8B desktop 실표시, G-8C 실제 Provider, G-9 운영 canary와 G-10
동일-lineage live lease, G-11 빈 candidate explicit adoption, G-12 divergent candidate quarantine와
G-13 민감도 고정 실행까지
통과했다. 위 미지원 범위는 자동 추정하거나 성공으로 표시하지 않고 fail closed한다.

독립 알림은 현재 사용자의 DPAPI/CLI credential 경계를 보존하기 위해 LocalService가 아니라
`\Ari\AgentCloud`와 `\Ari\NotificationConsumer` 두 Interactive/Limited 로그온 작업으로 설치한다.
브라우저와 launcher child 수명에는 종속되지 않지만 Windows 사용자 로그온 세션에는 종속된다.
설치 및 read-only preflight는 다음과 같다.

```powershell
npm run install:agent-cloud:user-tasks
npm run test:agent-cloud:user-bootstrap-acl
npm run preflight:notification-service
npm run preflight:notification-service:web-push
npm run preflight:agent-cloud:user-cutover
```

bootstrap은 Agent Host token과 status HMAC key를 CurrentUser DPAPI로 암호화하고 현재 사용자,
SYSTEM, Administrators만 허용하는 protected DACL에 저장한다. preflight는 두 task와 DPAPI/DACL
검증 결과만 확인하며 token 원문을 출력하지 않는다. 2026-08-09 설치 결과 두 task는 Ready,
Interactive/Limited이고 desktop preflight는 `ready:true`다. 실제 사용자 DB는 자동 migration하지
않았으며 현재 남아 있는 schema v10 Host를 정상 종료하고 사용자가 공식 v11 upgrade를 수행하기
전에는 새 task를 Start하지 않는다. cutover preflight는 loopback listener, safe Host health,
marker 개수와 정지 상태의 DB schema만 읽고 `writesPerformed:false`, `secretsRead:false`를
반환한다. 활성 Host가 있으면 live DB를 열지 않으며 legacy/exact 계약을 구분한다. 정상 종료 뒤
남은 marker에는 공식 writer recovery를, schema v10에는 v11 offline upgrade를 지시하되 자동으로
수행하지 않는다. 강제 종료로 nonempty WAL/SHM이 남으면 전용 stopped-WAL recovery가 logical
backup을 먼저 생성하고 offline lock 아래 checkpoint한 뒤 schema 동일성과 sidecar 0을 검증한다.
파일을 직접 삭제하지 않는다. 공식 writer/WAL recovery와 v11 upgrade 뒤
`npm run start:agent-cloud:user-tasks`가 marker/port/task를 재검사하고 exact
`0.4.12-ac10g12`/protocol v9/schema v11 Host health 및 production Web health에 실패하면 두
작업을 다시 중지한다. 로그온 작업은 Next development/HMR server를 사용하지 않는다.
Web Push 세 항목은 AC-07 선행조건 때문에 계속 blocked다.

CurrentUser 운영 중지는 먼저 3210의 현재 health가 exact Host
`0.4.12-ac10g12`/protocol 9/schema 11인지 확인한다. 일치할 때만 DPAPI bootstrap을 메모리에
복호화해 authenticated shutdown을 요청하며 stdout/stderr와 자식 환경에는 투영하지 않는다.
notification consumer에는 content-free stop-file을 전달하고 두 Scheduled Task, 3100/3210
listener와 writer marker가 모두 정리된 뒤에만 `stopped:true`를 반환한다. restart는 이 stop과 기존
fail-closed activation을 합성하며 start 실패 시 다시 safe stop을 시도한다. production Web child는
`ARI_WEB_PARENT_PID`의 liveness를 감시해 launcher가 종료되면 listener를 닫는다.

2026-08-10 실제 사용자 설치의 연속 두 번 restart canary는 중지 시 listener 0/marker 0,
재시작 시 exact Host/Web `ok`와 `storage:ready`, 두 로그온 작업 `Running`으로 수렴했다. 첫 시도에서
발견한 Web child orphan은 parent-liveness 감시 추가 뒤 재현되지 않았다. 이 결과는 Windows 로그오프
뒤 실행이나 machine service를 의미하지 않는다.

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
- custom server의 browser 요청 0 loopback self-probe, ready-before-initialize 차단과
  고정 오류 투영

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
  전에 health compatibility에서 거절한다. 현재 계약은 protocol v9/Host
  `0.4.12-ac10g12`/schema v11이다.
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

## 예약 Work Architecture/Test/Usage Monitoring 역할 확장 evidence

- 생성·명시적 재고정 UI/API의 canonical 전문 역할 순서는
  `researcher → coder → tester → architect → usage-monitor → analyst`다. 사용자는 역할만 선택하며 실제
  Agent/package/provider/model/runtime/reasoning/permission revision은 서버가 Registry에서
  캡처한다.
- Host composer와 Web projection은 같은 역할 집합을 사용한다. 각 Test/Architecture/Usage task는
  별도 durable Task와 assignment/event/usage provenance로 남고, 모든 specialist 완료 뒤
  Verifier와 Main synthesis가 실행된다.
- Test 역할은 테스트 계획과 제공된 실행 증거를 검토한다. 직접 runtime evidence가 없으면
  명령이나 테스트를 실행했다고 주장할 수 없다. Architecture 역할은 구조·경계·확장성·보안·
  운영 위험을 검토하며 구현 변경 완료를 주장하지 않는다.
- Usage Monitoring 역할은 실행 시점까지 정산된 Project 범위의 bounded aggregate snapshot만
  받는다. 예약 원문, 대화 이력, 승인 피드백, dependency 결과와 내부 ID는 주입하지 않으며
  측정 불가 token/cost를 0으로 만들지 않는다.
- composition protocol과 DB schema는 역할 값을 이미 versioned ID로 보존하므로 이번 확장에
  migration이나 Host protocol version 변경은 없다. 기존 3개 역할 예약은 그대로 유효하다.
- 집중 검증은 UI canonicalization, strict Web mutation, immutable package composition,
  Host durable graph, Web projection, terminal replay와 usage role 검증 및 인접
  Store/Orchestrator 회귀를 포함한 9 files / 99 tests 및 typecheck를 통과했다. 실제 사용자 Schedule 생성과 Provider 호출은
  수행하지 않았다.
- 상위 Schedule panel과 editor에 남아 있던 `internal` 전용 UI 필터를 제거해
  composition v3의 public/internal/confidential 지원 범위와 일치시켰다. 격리 production
  Playwright 9/9가 세 viewport에서 민감도별 Project 선택, 6-role 표시, CRUD/rebind/conflict,
  overflow 0과 serious/critical axe violation 0을 확인했다.
- 승인된 production 전환 뒤 Host `0.4.12-ac10g12`/protocol 9/schema 11과 Web
  `ok`/storage `ready`를 확인했다. 기존 실제 UI의 5-role 확인 뒤 Usage parity production build도
  같은 exact Host/Web 상태로 재활성화했으며, 새 6-role editor는 격리 production E2E에서
  body/dialog overflow 0, viewport 안 footer와 접근성 gate를 통과했다.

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
보존한다. exact stale maintenance lock은 다음 획득에서 자동 회수하고 v10 rollback은 canonical
path gap을 만들지 않는다. 다만 crash-left displaced hard-link alias는 별도 복구 절차가 고정될
때까지 수동 삭제·재작성하지 않는다. 미지원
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
AC-10G-4 rollback은 notification aggregate와 post-upgrade durable event를 보존하고 네
notification index와 schema-v11 migration row만 제거한다. rollback 뒤에는 protocol v6/
schema v10 compatibility Host만 기동하며 v7 Web과 혼합하지 않는다.
AC-10G-5 rollback은 이미 생성된 `approval-required` notification과 delivery job을 삭제하지
않는다. v8 producer를 비활성화하더라도 이전 ledger를 읽는 compatibility projection을 유지하고,
stale lock 파일을 수동 삭제하지 않는다.
composition v2 Schedule이 한 번이라도 기록된 뒤에는 v1-only Host를 같은 DB에 바로 기동하지
않는다. v2를 이해하는 compatibility reader를 유지하거나 v2 생성 전 검증 backup으로
복원해야 하며, rollback을 위해 기존 aggregate를 임의 재작성하지 않는다.
