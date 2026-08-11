# Ari Agent Cloud 설계 패킷

상태: **AC-08A~G·AC-09A~G 완료, AC-10 loopback Scheduled Assistant 운영 gate 통과. G-8B Windows desktop 실표시, G-8C 실제 Provider 3-call, G-9 운영 canary, G-10 동일 DB lineage live lease, G-11 빈 clone offline adoption, G-12 데이터 보유 divergent clone 격리, G-13 public/internal/confidential 정책 고정 green. CurrentUser DPAPI 기반 AgentCloud/알림 로그온 작업과 실제 GitHub Host-crash canary green. machine service와 AC-07 실제 원격 canary 보류**
작성 기준일: 2026-08-09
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
- [AC-03A Runtime Terminal Consumer 규격](./ac03a-terminal-consumer-spec.md): generic outbox ack와 분리된 durable claim/ack/defer, Store-first exactly-once 정산과 background worker activation gate
- [AC-03A Windows Process Controller 규격](./ac03a-windows-process-controller-spec.md): production Codex 실행 전에 필요한 immutable entrypoint, Job Object orphan-0와 crash recovery P0 계약
- [AC-03A 완료 보고서](./ac03a-final-report.md): 구현 범위, 실제 canary, process audit, 전체 gate와 후속 제한
- [AC-03B Shell Terminal 실행 규격](./ac03b-shell-terminal-execution-spec.md): 지속형 shell terminal의 상태, output cursor, attach, 입력, resize, 종료와 ConPTY activation gate
- [AC-04/AC-05 구현 보고서](./ac04-ac05-implementation-report.md): Local Git, Forge parity, schema v8, durable orchestration evidence와 실제 외부 canary 보류 항목
- [AC-06 Web Agent IDE Beta 완료 보고서](./ac06-web-agent-ide-beta-report.md): pane Workbench, Inbox/Review, provenance, Agent revision rollback, 반응형·접근성·Terminal canary evidence
- [AC-07 Remote PWA·운영 보안 실행 규격](./ac07-remote-pwa-security-spec.md): device/passkey/session/revoke 최소 권한 계약과 remote bind 활성화 전 보안 게이트
- [AC-07B loopback 관리 기반 보고서](./ac07b-loopback-remote-admin-report.md): schema v9 migration/rollback, redacted Host RPC, 관리 API/UI와 remote activation 보류 근거
- [AC-07C1 loopback Passkey·세션 보고서](./ac07c-loopback-passkey-session-report.md): WebAuthn ES256, one-shot ceremony, short-lived cookie session과 rotation의 첫 보안 slice
- [AC-07C2 인증된 원격 Run 투영 보고서](./ac07c2-authenticated-run-projection-report.md): Host 권한 판정, Inbox/Run/R1 승인과 artifact metadata의 loopback 최소 투영
- [AC-07C3a Host-owned diff 투영 보고서](./ac07c3a-host-owned-diff-report.md): exact Run/Task/Attempt/workspace provenance와 content-free Git numstat projection
- [AC-07 최종 구현 보고서](./ac07-final-report.md): clarification, authenticated WebSocket revoke, mobile PWA, private TLS/overlay gate와 실제 canary 보류 경계
- [AC-07 실제 원격 canary 실행서](./ac07-remote-canary-runbook.md): 비밀 비노출 preflight, 단일 Host/Web launcher, 모바일 검증과 revoke evidence 절차
- [AC-08 Custom Agent Platform 실행 규격](./ac08-custom-agent-platform-spec.md): package manifest, 서버 소유 capability review와 설치·publish·dispatch 분리 경계
- [AC-08 최종 구현 보고서](./ac08-final-report.md): immutable catalog, Agent Studio, evaluation, signed capability registry와 template 검증 결과
- [AC-09 Managed Tools & Browser Runtime 규격](./ac09-managed-tools-browser-spec.md): capability-bound runtime, credential/probe, supervised MCP와 managed Browser 후속 계약
- [AC-09A Managed Tool Runtime Binding 보고서](./ac09a-managed-tool-runtime-report.md): fail-closed Host aggregate/RPC/API와 AC09-01/02 검증 결과
- [AC-09 Managed Tools & Browser 구현 보고서](./ac09-implementation-report.md): credential/probe/invocation/Browser/UI/orchestrator 구현과 실제 운영 canary evidence
- [AC-10 Scheduled Assistant 실행 규격](./ac10-scheduled-assistant-spec.md): durable Schedule, timezone/DST, dispatch·알림·UI의 단계별 안전 계약
- [Deployment Proposal과 Forge 승인 경계](./deployment-proposal-approval-spec.md): 서버 증거 기반 review-only 제안과 exact R2/R3 차단 계약
- [Usage Monitoring Agent 실행 규격](./usage-monitoring-agent-spec.md): 프로젝트 단위 bounded telemetry, 측정 불가 보존과 읽기 전용 Work 역할 계약
- [공간융합연구소 팀장용 Ari 개인비서 수동 테스트 실행서](./manual-test-runbook-ac10-s7.md): 팀 관리·일정·GIS 리서치/기획·컨설팅·교육·개발·문서·품질 업무를 현재 지원 수준과 향후 확장 경계로 나눈 실행 시나리오
- [직접 입력용 Excel 체크리스트](../../outputs/ari-spatial-lead-manual-test-20260806/Ari_%EA%B3%B5%EA%B0%84%EC%9C%B5%ED%95%A9%EC%97%B0%EA%B5%AC%EC%86%8C_%EA%B0%9C%EC%9D%B8%EB%B9%84%EC%84%9C_%EC%88%98%EB%8F%99%ED%85%8C%EC%8A%A4%ED%8A%B8.xlsx): 11개 시나리오·111개 체크 항목·결함/산출물/Agent 확장 계획을 한 파일에서 기록하고 자동 집계
- [검증 파이프라인 최적화](./validation-pipeline-optimization.md): 빠른 변경 검증, 캐시 무효화, 준비된 E2E와 최종 전체 gate의 분리

## 현재 구현과의 관계

현재 Ari에는 Registry/workspace, 별도 Agent Host와 SQLite WAL durable state,
RuntimeSession/queue/outbox, Chat AgentSession v2, private binary staging,
server-only dispatch foundation, terminal assistant/Usage exactly-once 정산과
Web cancel의 durable intent가 구현되어 있다. prompt와 canonical workspace는
hash/count로 결합하고, production stdout은 완전한 strict UTF-8 JSONL 한 줄을
구조화·redaction한 뒤에만 기록하며 raw stderr는 고정 suppression event로
대체한다. telemetry가 없는 attempt는 token/cost 숫자를 만들지 않고
`unavailable`로 남긴다.

interactive Work의 현재 정식 실행 역할은 Main/Planning/Research/Coding/Analysis/
Architecture/Test/Usage Monitoring/Deployment Readiness/Verification이다. Architecture와 Test task는 독립이면 병렬 실행할 수 있고
실제 Agent/provider/model provenance가 대화별 Run 이력에 남는다. Test 역할은 현재 read-only
경계에서 테스트 계획과 실행 증거를 검토하며, 직접 실행 증거 없이 명령 실행을 주장하지 않는다.
예약 Work도 Research/Coding/Test/Architecture/Usage Monitoring/Deployment Readiness/Analysis 전문 역할을 같은 exact
Agent/package/provider/model/reasoning 고정 계약으로 선택할 수 있다. 예약 생성은 게시·평가되어
실행 가능한 역할별 Agent가 없으면 저장 전에 fail closed한다.
Schedule UI는 active public/internal/confidential Project를 모두 표시한다. 7-role production
Playwright 9/9가 desktop/768px/360px에서 역할 선택·payload·CRUD/rebind/conflict와 접근성·overflow
gate를 통과했다.
Usage Monitoring은 서버가 만든 Project 범위 집계만 읽으며 미측정 token/cost를 0으로 만들지 않는다.
Deployment Readiness는 외부 mutation·workspace·Tool을 차단한 review-only 역할이다.

2026-08-11 Usage Monitoring interactive Work 역할을 production에 배포했다. CurrentUser 재활성화는
exact Host `0.4.12-ac10g12`/protocol 9/schema 11과 Web `ok`/storage `ready`로 수렴했다. 실제
Settings에서 복제 가능한 template과 선택 가능한 역할, 실행 연결 설명을 저장 없이 확인했고
1280×720 dialog/page overflow와 console warning/error는 모두 0이었다. 후속 Scheduled Work
parity도 배포했으며 격리 production Playwright 9/9가 desktop/768px/360px의 6-role editor,
paused-first CRUD/rebind/conflict와 접근성·overflow gate를 통과했다.

2026-08-09 현재 상태는 다음과 같다.

| 상태 | 근거와 범위 |
|---|---|
| 전체 코드 gate 통과 | AC-10G-13 production 기준선은 분리 `npm run check` 구성 gate와 Vitest 247 files / 1,784 tests 중 245 files·1,780 tests 통과(2 files·4 tests 의도된 skip), Next.js production build와 exact Host `0.4.12-ac10g12`/protocol v9/schema v11 Gateway restart recovery를 통과했다. 2026-08-10 CurrentUser stop/restart 및 Research readiness UI 보강 뒤에는 secret scan, app typecheck, Agent Host build, 전체 lint, Vitest 248 files / 1,788 tests 중 246 files·1,784 tests 통과(2 files·4 tests 의도된 skip), production build와 격리 Gateway restart를 재검증했다. 승인된 정상 중지→build→재활성화 뒤 실제 Web에서 새 코드 Work/Research readiness 문구, 오래된 R4C 문구 0과 console 오류 0을 확인했다. notification/Schedule Playwright 12/12도 desktop/768px/360px에서 통과했다. |
| AC-10G-3 history query·migration 집중 gate | schema v10은 `assistant-schedule` outbox만 `(aggregate_id, aggregate_version, sequence)`로 찾는 partial index를 추가한다. 실제 history head/cursor/provenance SQL을 캡처한 query-plan 검증에서 unrelated outbox 100,000건이 있어도 세 SQL 모두 해당 index의 `SEARCH`를 사용하고 `outbox_events` global scan은 0이었다. 활성화 600회에서 `limit=1`의 provenance DB 결과는 summary 1행 + 요청 activation detail 1행, 총 2행으로 bounded됐다. exact offline v9→v10 upgrade/rollback과 충돌·dangling path·race 부정 테스트도 통과했다. process hard-kill 뒤 stale maintenance lock 및 link 교체 중단 자동 복구는 이 evidence에 포함되지 않는다. |
| AC-10G-4 notification index·delivery replay 집중 gate | schema v11은 `assistant-notification`에만 적용되는 created/state/project/project+state 네 partial expression index를 추가하고 목록 SQL을 실제 필터 조합별 exact index로 고정한다. unrelated aggregate 100,000건을 넣은 query-plan canary에서 네 조합 모두 전용 index를 사용하고 임시 sort가 0이었다. v10→v11 DDL은 명시적 offline transaction이며 injected failure rollback, sidecar·hard-link 차단, 재실행 receipt와 데이터 보존 v11→v10 schema rollback을 검증했다. browser ACK/defer는 동일 operation ID의 Host durable command로 응답 유실을 exact replay하며 컴포넌트가 같은 body로 한 번 재시도한다. |
| AC-10G-5 approval·hard-kill recovery 집중 gate | 일반 Work가 durable `awaiting-approval`에 진입한 뒤 Host가 exact Project/Thread/Run과 plan revision을 다시 확인하고 content-free `approval-required` 알림 및 채널 job을 한 transaction으로 기록한다. 동일 operation은 Host durable command와 deterministic notification ID로 exact replay되며 알림 장애가 Work를 실패시키거나 승인 gate를 우회하지 않는다. maintenance lock은 exact metadata/file identity와 소유 PID 부재를 두 번 검증한 경우에만 다음 획득에서 자동 회수한다. 실제 자식 process 생존 중 거절→강제 종료→자동 회수→원본 보존과 변조 evidence 보존을 검증했다. hard-link 교체 link-gap은 계속 fail closed다. |
| AC-10G-6 multi-Web recovery fence 집중 gate | startup pending-scope recovery는 Host SQLite의 fixed-name lease를 획득하고 page/최종 반환 전 epoch를 갱신한다. 신규 scope prepare는 같은 immediate transaction에서 active recovery lease를 확인하므로 다른 Web process가 복구 중이면 durable journal 생성 없이 retry 가능한 503으로 fail closed한다. begin 응답 유실 replay, 만료 후 epoch takeover, stale renew/end 거절과 fence 상실 시 성공 보고 차단을 검증했다. |
| AC-10G-7A rollback canonical-path 집중 gate | v10→v9 restore는 검증된 displaced 원본을 보존한 상태에서 restore image를 canonical DB 경로 위로 한 번에 atomic rename한다. 교체 뒤 오류도 displaced 원본을 atomic rename으로 복원한다. 교체 전·후 injected failure에서 canonical 경로가 사라지는 순간 0, 다음 rollback 수렴과 maintenance-lock 회귀 40/40을 확인했다. crash-left alias 후속은 G-7B/C에서 닫았다. |
| AC-10G-7B/C crash-left alias·PID reuse 집중 gate | hard-link 생성 전에 lock owner/PID/creation FILETIME과 원본·candidate identity 및 세 basename을 durable marker로 fsync한다. exact owner/file evidence일 때만 alias·candidate·marker를 회수하며 canonical path는 삭제하지 않는다. G7C focused 57/57과 설치된 Broker canary exact=true/reused=false를 통과했다. 기존 schema v1 marker는 보수적 PID 검사로만 호환한다. |
| AC-10G-8A DB lineage namespace 집중 gate | DB 내부 immutable UUID에서 namespace를 파생해 DB 이동은 동일 namespace, 같은 경로의 독립 DB 교체는 별도 namespace로 격리한다. 기존 path-hash namespace는 exact owner를 검증하고 DB-referenced blob만 새 namespace로 복사하며 원본은 삭제하지 않는다. 집중 4 files / 67 tests가 통과했다. |
| AC-10G-8B/C Windows desktop·Provider canary | launcher-owned user-session consumer, HMAC heartbeat/live PID capability와 fixed-copy Windows balloon adapter를 연결했다. 격리 SQLite 실표시 canary는 desktop `delivered`, browser `disabled`, Provider call 0으로 통과했다. 수정 후 승인된 Scheduled Provider canary는 전용 store/workspace에서 Researcher·Verifier·Main Agent binding, Provider role researcher·verifier·synthesizer로 Codex `gpt-5.6-terra/low`를 정확히 3회 호출했다. claim/ACK, defer 0, completed projection과 `cli_reported` usage input 41,711 / output 141 / total 41,852를 확인했다. |
| AC-10G-9 운영 canary | 결정론적 가속 시각으로 90개 daily occurrence, 5회 DB close/reopen, 매 occurrence scheduler epoch takeover, 매 회 backward pre-due probe와 7일 offline jump 1회를 실행해 dispatch job 90개·중복 0을 확인했다. exact 100 microusd 정산 뒤 다음 Agent attempt는 `budget_exhausted`로 Provider 전에 차단됐고, request canary는 sidecar에서만 복구되며 SQLite/public projection 누출 0이었다. 집중 Vitest 6 files / 77 tests와 notification/Schedule Playwright 12/12가 통과했다. 이 canary의 실제 Provider 호출은 0이다. |
| AC-10G-10 DB lineage live lease | DB 내부 lineage UUID에서 path-independent machine-local lease를 파생해 Host 준비 전에 획득하고 Runtime/Schedule drain 뒤에만 해제한다. 서로 다른 경로의 동일 DB 복제본은 두 번째 Host가 안전한 503으로 차단되며, 첫 Host 정상 종료 또는 exact stale-owner hard kill 뒤 인계된다. 집중 2 files / 20 tests가 통과했다. lineage UUID를 받기 전에 이미 각각 복제·초기화되어 서로 다른 UUID가 된 pre-G8 복제본은 자동 상관하지 않는다. |
| AC-10G-11 explicit lineage adoption | 두 Host DB를 모두 정지하고 canonical/candidate를 명시한 offline preflight를 제공한다. candidate Schedule 0건, 고정 request namespace가 없거나 exact owner marker만 존재하고 두 DB가 current schema·single-link·sidecar 0일 때만 path-free confirmation token을 발급한다. exact token apply는 candidate lineage와 durable audit aggregate를 한 transaction으로 변경하며 lost stdout 재실행은 같은 receipt로 수렴한다. 집중 G-10/G-11 2 files / 10 tests가 통과했다. 예약 데이터나 request bytes가 있는 clone은 병합하지 않고 거절한다. |
| AC-10F-S7 보관 복원 집중 gate | archived Schedule은 서버가 저장된 Project/Thread로 현재 scope를 다시 캡처한 뒤 `paused`로만 복원한다. replay를 scope 재캡처보다 먼저 확인하고 browser body는 `operationId + expectedVersion`만 허용한다. 복원은 `nextRunAt`을 만들거나 queue job을 생성하지 않으며 `restored` durable/public history와 이후 활성화의 archive-restore provenance를 보존한다. API/server 6 files / 67 tests, Host/runtime 4 files / 98 tests(실제 임시 DB AgentHostServer client round-trip 포함)와 UI state 9 tests가 통과했다. Schedule E2E 9/9와 강화된 restore desktop/tablet/360px 시나리오도 통과했다. 강화 전체 중 복원과 무관한 모바일 Host 장애 격리 시나리오가 한 번 timeout됐으나 동일 빌드 단독 재실행은 통과했다. 위 전체 코드 gate도 현재 S7 트리에서 통과했다. |
| 전체 UI gate 통과 | Playwright 81 passed / 60 viewport-specific skipped. dual workspace, Coder worktree 권한, Settings, terminal과 업무 진행률 접근성을 desktop/tablet/mobile에서 재검증 |
| Host-owned Runtime 연결 | 현재 코드 계약은 global RPC protocol v9/schema v11, exact Host `0.4.12-ac10g12`이다. protocol v6/Host `0.4.7-ac10f-s7`/schema v10, protocol v7/Host `0.4.8-ac10g4`/schema v11, protocol v8/Host `0.4.9-ac10g5`/schema v11과 Host `0.4.10-ac10g6`, `0.4.11-ac10g10`은 역사적 기준선이며 현재 Web/Host 조합이 아니다. authenticated LocalService Broker, immutable bundle, N-API data channel, controller journal, RuntimeSession supervisor, framed JSONL, runtime-exit ACK와 terminal delivery ledger가 실제 Host 경로로 연결된다. 기존 schema v10 운영 DB는 Host를 멈춘 뒤 `npm run upgrade:agent-host:v11`을 명시적으로 실행해야 하며 자동 전환됐다고 간주하지 않는다. 더 오래된 DB는 버전별 offline migration을 순서대로 거친다. |
| 실제 Host canary 통과 | `gpt-5.6-terra` read-only 실행이 Host에서 `completed`와 controller `empty`로 수렴하고 terminal delivery claim 1건을 생성. 측정 usage input 12,226 / cached input 12,032 / output 11 |
| 실제 Store 정산 canary 통과 | Store pending → Host terminal → assistant completed + Usage 1건 → terminal ack 1건. 독립 실행에서 측정 usage input 12,506 / output 11 |
| 실제 cancel·Host crash 감사 통과 | 실제 Codex cancel 뒤 exact root orphan 0, 실제 Host 강제 종료 뒤 exact root orphan 0과 Broker service 생존 확인 |
| 설치 경계 통과 | Broker SHA-256 `BA2B1FA71EB1328E705A7D8DC569FCE62739C8C2749A4A6C708921FC1CC1D25E`; restricted service SID/DACL/remote rejection/client SID, bundle/addon ACL, synthetic lifecycle와 Host-exit orphan 0 재검증 |
| 개인 비서 기본 실행·명시적 원격 쓰기 | `npm run dev:agent-cloud` 자체가 launcher의 `-EnableCodexRuntime -EnableGitRuntime` opt-in을 전달해 Codex와 로컬 Coder worktree를 켠다. terminal, Forge와 원격 push는 별도 명시적 opt-in이며, 공개 start API와 silent legacy fallback은 없다 |
| AC-03A 최종 process audit 통과 | 현재 설치 hash의 실제 Codex Broker 강제 종료/서비스 재시작에서 `KILL_ON_JOB_CLOSE`, exact Runtime root/Broker orphan 0과 재시작 후 service boundary 정상 확인 |
| AC-03B Host-owned Shell Terminal 완료 | 설치/작업공간 Broker hash `8E92E54FAD1132728C93B3BA025CBA3E5AF3A8D0EF9CDE7D7060A706CB3A32FD` 일치. authenticated ConPTY canary, Host-owned 서로 다른 workspace 2세션, distinct PID, 동일 PID warm attach, 연속 output, secret redaction, controller empty 2건, restart 상태 보존/respawn 0, Host 강제 종료 exact orphan 0 통과. |
| AC-04/AC-05 Web→Host gate 통과 | schema v8 offline migration/rollback, actual local Git worktree/artifact, GitLab/GitHub mock conformance, approved Forge replay/webhook, durable DAG/routing/gate/retry/budget/usage/history/revision 통과. Ari JSON v4 `ForgeConnection` Registry와 Settings의 GitHub/GitLab 타입별 등록·서버 probe·DPAPI credential 저장·browser redaction을 추가. Settings 첫 화면은 Coder/workspace/Forge first-Work readiness를 같은 fail-closed 계약으로 표시하고 실제 편집기로 이동한다. 현재 운영 대상은 GitHub HTTPS parity다. 2026-08-04 GitLab HTTPS/public read, access token DPAPI 등록, authenticated probe와 exact R2 branch push·Draft MR #1 replay도 통과했다. full multi-Agent GitLab first Run과 provider-side credential expiry/revoke canary 전까지 production acceptance는 보류한다. 완료 Work는 Web에서 push와 Draft PR/MR의 exact R2 payload/hash를 각각 검토하며 Host가 connection revision과 DPAPI credential을 다시 확인한다. credential-isolated push는 workspace-relative private stage, attested Git executable, fixed HTTPS origin과 CAS lease를 사용한다. 실제 Host를 synthetic remote push 직후 종료한 canary에서 push 1회, 중복 0, restart `applied`, replay stable을 확인했다. Ari Web Work의 specialist 2명/verifier/Main synthesizer를 실제 Host RPC/SQLite Attempt로 3회 연속 완료하고 Host 재시작 history를 검증. 우측 패널은 ownership-bound no-store Host 원장에서 Agent/Provider/Model revision과 usage source를 표시하며 prompt/path/hash/fence를 노출하지 않음. 2026-07-27 실제 GitHub Draft PR #1을 exact R2 승인으로 생성하고 응답 유실 뒤 같은 idempotency replay가 외부 객체를 중복 생성하지 않음을 확인했다. 같은 날 실제 Registry의 All4land Research, Codex Terra Coder, Codex Luna Verifier, Codex Sol Main을 사용한 revision 9 Work Run도 `completed`로 수렴했고 Host 원장에 네 Attempt와 측정 token 64,003개가 정산됐다. 2026-07-28에는 실제 Terra Coder가 Host worktree에 산출물 한 개를 commit하고 명시적/독립 Luna Verifier가 관리 workspace의 내용·hash·byte count·commit을 검증해 `completed / passed`로 수렴했다. 2026-07-29에는 재부팅 복구 뒤 실제 All4land Research, Terra Coder, Luna Verifier, Sol Main을 사용한 같은 Run의 Host commit을 exact R2 두 단계로 GitHub branch에 push하고 Draft PR #2를 생성했으며, 원격 head 일치와 idempotent replay 중복 0을 확인했다. 2026-08-04에는 GitLab branch SHA와 Draft MR #1 source SHA가 일치하고 push/MR 각각의 replay가 같은 action/version으로 수렴하며 source branch MR 1건을 유지하는 것도 확인했다. 2026-08-09에는 Antigravity `gemini-3.6-flash-high` Research, Codex Luna Verifier, Codex Sol Main의 실제 공식 출처 조사 Work Run이 `completed / passed`로 수렴했다. 같은 날 실제 GitHub push 직후 Host exit 86→restart reconciliation `applied`, replay remote push 0, Ari credential 제거 뒤 추가 ref 0과 [Draft PR #3](https://github.com/trulyrain/Agent/pull/3)을 확인했다. |
| AC-07B loopback 관리 기반 통과 | Agent Host schema v9와 v8→v9 offline backup/migration/rollback, hash-only device/session journal, redacted inventory RPC, version-fenced idempotent device revoke를 구현했다. same-origin loopback 관리 API와 Settings에서 장치·세션·capability를 조회하고 장치와 모든 active session을 원자적으로 폐기한다. desktop/tablet/mobile UI와 접근성을 검증했다. WebAuthn pairing, TLS/private overlay, CSRF/rate-limit, WebSocket epoch disconnect와 mobile PWA가 없으므로 remote bind는 계속 비활성이다. |
| AC-07 코드 기준선 | ES256 WebAuthn과 short-lived hash-only session, 최소 remote projection, raw-answer 비저장 clarification gate, authenticated WebSocket epoch revoke, Inbox/R1/Run/diff/artifact PWA 및 private TLS/overlay startup gate를 연결했다. 자동화된 보안·반응형 E2E는 통과했으며 기본 listener는 loopback-only다. 실제 Windows Hello·외부 모바일·사설 TLS revoke canary와 일반 remote bind 승인은 보류한다. |
| AC-08 Custom Agent Platform | schema v1 manifest/review, content-addressed staging, Host-owned immutable catalog, 평가 통과 default와 exact dispatch, Agent Studio, Ed25519 Publisher·Tool/MCP registry, 팀/Project template을 연결했다. package/model/runtime/예산 정책과 project digest pin은 신규 Run snapshot에 고정되고 rollback은 기존 Run을 바꾸지 않는다. |
| AC-09 Managed Tools & Browser | **완료**. set-only credential, MCP HTTPS/stdio probe·invocation, exact approval, cancel/restart stale 방지, production Browser session/artifact, Agent Studio와 Tools & Browser Workbench를 연결했다. package-bound Work와 R0 Chat의 실제 Codex Tool round-trip을 각각 3회 완료했다. 보호 MCP bundle/native Job Object는 실제 probe/invoke와 cancel/Host-crash orphan 0을 통과했다. Browser도 실제 Chromium navigation/capture, Host-crash descendant orphan 0, DPAPI cookie request와 safe DOM/SQLite/artifact/argv/ciphertext leak 0을 통과했다. |
| AC-10 Scheduled Assistant | **loopback 운영 범위 충족, 전체 범위 부분 충족**. G-12는 Schedule/request bytes가 있는 divergent candidate를 content-free inventory와 offline confirmation으로 영구 격리하고 해당 DB의 Host 시작을 503으로 차단한다. G-13 composition v3는 Project 민감도를 policy hash에 고정하고 Provider/Runtime `maxSensitivity`, scope commitment, Host task privacy class와 실행 시점 Project를 일치시킨다. public/internal/confidential 예약을 모두 지원하되 허용 모델이 없으면 fail closed한다. custom Web server는 listener 직후 loopback health self-probe가 AriRuntime/worker 초기화를 확인하기 전에는 ready를 선언하지 않으며 Next whole-project NFT 경고도 제거됐다. CurrentUser DPAPI bootstrap과 `\Ari\AgentCloud`/`\Ari\NotificationConsumer` Interactive/Limited 로그온 작업을 설치했고 desktop preflight는 green이다. read-only cutover preflight는 활성 legacy Host의 live DB를 열지 않고 stop→marker/WAL recovery→사용자 승인 v11 migration→exact task activation 순서를 강제한다. 실제 사용자 DB는 logical WAL backup 후 schema v11로 전환됐고 로그온 작업은 production Web/Host health 모두 green이다. authenticated stop/start/restart와 Web parent-liveness를 추가했으며 실제 연속 2회 restart에서 listener/marker orphan 0과 exact Host/Web 복구를 확인했다. machine service·로그오프 생존과 AC-07 실제 원격 canary는 미지원이다. |

2026-08-10 Agent 역할 라우팅 보강으로 사용자 단일 역할 Planning Agent는 Work의 계획·재계획에
실제로 배정되며, Main Agent는 지휘와 최종 종합을 유지한다. 두 Agent의 exact revision/provider/
model/reasoning이 Run 이력과 Web inspector에 분리되어 나타난다. 실행 연결이 없는 확장 역할은
Settings에서 `실행 연결 준비 중`으로 비활성화한다.

해당 역할 라우팅 빌드는 CurrentUser production에 정상 배포됐다. 실제 Settings 화면에서
Planning Agent 템플릿, 실행 미연결 역할 비활성화, 새 Agent의 유효한 기본 역할과 console
오류 0을 확인했으며 Host/Web는 protocol 9/schema 11 exact health를 유지한다.

Coder의 최신 경계는 `workspaceAccess: git-worktree`를 명시한 Agent만
선택되며 LLM process는 계속 read-only로 실행된다. Coder의 strict JSON
텍스트 제안을 Host가 exact Attempt worktree에 commit하고
content-addressed artifact로 캡처한다. 격리 통합 테스트에서는 실제 임시
Git 저장소, authenticated Agent Host RPC, commit trailer, clean worktree와
Files 미리보기를 확인했다. 실제 Codex Coder canary도 관리 workspace
재읽기와 downstream evidence 검증까지 통과했다. GitLab Draft MR은 아직
남아 있다.

취소 복구는 오래된 영구 실패가 신규 intent를 굶기지 않도록 실패 항목에서도
순환 cursor를 전진시키고, Host 503 뒤 추가 HTTP 요청 없이 5초부터 최대 5분의
bounded backoff로 재시도한다. 동일 idempotency key replay는 현재 lease,
owner/epoch, generation, minimum version과 non-secret provenance를 다시 확인하고
이미 terminal인 session은 과거 `cancelling` snapshot 대신 현재 terminal 상태를
반환한다.

Codex supervisor와 Work specialist 정산 경로는 명시적으로 opt-in한 Agent Host에만
주입된다. 기본 launcher는 계속 fail closed한다. AC-03A의 Host-owned Codex JSONL
slice와 지속형 shell terminal, Local Git/worktree, durable orchestration
구현은 완료했다. Gemini/Claude/Antigravity CLI parity와 AC05-06의 실제
GitLab branch push·draft MR은 외부 선행 조건으로 남아 있다. GitHub parity 범위에서는 실제 Research
provider+Codex+verifier+Main Work Run과 별도 Draft PR canary가 각각 통과했다.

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

## Deployment Readiness Agent 기준선

2026-08-11 기준 `deployer`를 Interactive/Scheduled Work에 연결했다. 서버 소유 snapshot은
식별자·경로·origin·credential·content 없이 Project의 workspace, Forge와 verified completed
Work 집계만 제공한다. Deployer의 workspace/Tool grant는 실행 시 강제로 제거되며 snapshot
부재는 Provider 호출 전에 실패한다. 이 결과는 배포 승인이나 영수증이 아니다.

Forge `deploy`/`merge`/`delete` R3 action은 계속 `executable=false`/execute `409`이며 실제
외부 mutation은 수행하지 않는다. 세부 계약은
`docs/agent-cloud/deployment-readiness-agent-spec.md`를 따른다.

완료된 Deployer Work에는 서버가 content-free `DeploymentProposal`을 투영한다. Review 패널은
검증·산출물 근거와 rollback/배포 전·후 health/exact payload 승인 필수 항목을 표시한다.
제안은 항상 non-executable이며, Forge prepare/execute도 서버 completion assessment가
`completed/passed`가 아니면 Registry 또는 Host 호출 전에 거절한다. 세부 계약은
`docs/agent-cloud/deployment-proposal-approval-spec.md`를 따른다.

Review는 managed workspace readback receipt와 strict JSON 계약으로 rollback/배포 전 health/
배포 후 health의 verified/unverified/missing을 구분한다. R2는 rollback/pre-health를 요구하고
post-health는 배포 후 후속 항목으로 남는다. payload hash와 aggregate evidence commitment가
달라지면 승인은 재사용할 수 없다. 수동 확인은
`docs/agent-cloud/manual-test-deployment-evidence.md`를 따른다. exact R2가 실행된 경우 기존 Host SQLite journal에서
승인 payload hash와 외부 receipt hash를 Run별로 다시 불러오며 private repository, connection,
credential과 correlation/idempotency는 공개하지 않는다.

해당 후속 묶음은 전체 `npm run check`의 254 passed/2 skipped files,
1,829 passed/4 skipped tests, production build/Host restart와 Web Agent IDE production Playwright
15 passed/6 viewport skip 및 focused Review 3/3을
통과했다. 실제 Provider/Forge 호출과 외부 mutation은 0이다.

Trusted Deployment Health Runner는 immutable Program Files bundle, 최소 Git metadata ACL,
Runtime Broker 실제 실행, exact R2 승인, content-free attestation과 durable Host journal을 연결했다.
최신 production 재배포 뒤 고정 check 3개, root/descendant orphan 0, 격리 임시 DB restart
readback과 raw argument 저장 0을 재확인했다. runner usage telemetry는 `unavailable`이다.

기존 Settings/Schedule desktop·tablet·mobile production Playwright 9/9 기준선도 유지한다.
정상 CurrentUser 재활성화는 exact
Host `0.4.12-ac10g12`/protocol 9/schema 11과 Web `ok`/storage `ready`로 수렴했고 실제 public
Registry에서 enabled `Deployment Readiness Agent` 1개를 확인했다. Provider/Forge 호출,
사용자 Registry/Schedule mutation과 외부 배포는 0이다.
