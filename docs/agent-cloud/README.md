# Ari Agent Cloud 설계 패킷

상태: **AC-08A~G·AC-09A~G 완료, AC-10A~D loopback/mock executor·AC-10E Host notification core·AC-10F notification Web·Schedule 목록/상세/이력·paused-first mutation·Host 기준 trigger preview·고정 Agent/model/revision 요약·명시적 구성 재고정·pause→resume provenance·보관→일시정지 복원(S7), AC-10G-1 request retention·AC-10G-2 durable Project/Thread lifecycle fence·startup recovery와 AC-10G-3 schema v10 bounded history query 구현. 실제 Provider 운영 결합 canary·나머지 AC-10G·승인/native/closed-page 알림·AC-07 원격 canary 보류**
작성 기준일: 2026-08-05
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

2026-08-05 현재 상태는 다음과 같다.

| 상태 | 근거와 범위 |
|---|---|
| 전체 코드 gate 통과 | 현재 AC-10F-S7 트리의 `npm run check`: secret scan, app typecheck, Agent Host build, 전체 lint, Vitest 235 files / 1,712 tests 중 234 files·1,709 tests 통과(1 file·3 tests 의도된 skip), Next.js production build와 exact Host `0.4.7-ac10f-s7`/protocol v6/schema v10 Gateway restart recovery 통과. |
| AC-10G-3 history query·migration 집중 gate | schema v10은 `assistant-schedule` outbox만 `(aggregate_id, aggregate_version, sequence)`로 찾는 partial index를 추가한다. 실제 history head/cursor/provenance SQL을 캡처한 query-plan 검증에서 unrelated outbox 100,000건이 있어도 세 SQL 모두 해당 index의 `SEARCH`를 사용하고 `outbox_events` global scan은 0이었다. 활성화 600회에서 `limit=1`의 provenance DB 결과는 summary 1행 + 요청 activation detail 1행, 총 2행으로 bounded됐다. exact offline v9→v10 upgrade/rollback과 충돌·dangling path·race 부정 테스트도 통과했다. process hard-kill 뒤 stale maintenance lock 및 link 교체 중단 자동 복구는 이 evidence에 포함되지 않는다. |
| AC-10F-S7 보관 복원 집중 gate | archived Schedule은 서버가 저장된 Project/Thread로 현재 scope를 다시 캡처한 뒤 `paused`로만 복원한다. replay를 scope 재캡처보다 먼저 확인하고 browser body는 `operationId + expectedVersion`만 허용한다. 복원은 `nextRunAt`을 만들거나 queue job을 생성하지 않으며 `restored` durable/public history와 이후 활성화의 archive-restore provenance를 보존한다. API/server 6 files / 67 tests, Host/runtime 4 files / 98 tests(실제 임시 DB AgentHostServer client round-trip 포함)와 UI state 9 tests가 통과했다. Schedule E2E 9/9와 강화된 restore desktop/tablet/360px 시나리오도 통과했다. 강화 전체 중 복원과 무관한 모바일 Host 장애 격리 시나리오가 한 번 timeout됐으나 동일 빌드 단독 재실행은 통과했다. 위 전체 코드 gate도 현재 S7 트리에서 통과했다. |
| 전체 UI gate 통과 | Playwright 81 passed / 60 viewport-specific skipped. dual workspace, Coder worktree 권한, Settings, terminal과 업무 진행률 접근성을 desktop/tablet/mobile에서 재검증 |
| Host-owned Runtime 연결 | 현재 코드 계약은 global RPC protocol v6/schema v10, exact Host `0.4.7-ac10f-s7`이다. AC-10G-3 당시 protocol v5/Host `0.4.6-ac10g3` evidence는 schema v10 도입 시점의 역사적 기준선이며 현재 Web/Host 협상 계약이 아니다. authenticated LocalService Broker, immutable bundle, N-API data channel, controller journal, RuntimeSession supervisor, framed JSONL, runtime-exit ACK와 terminal delivery ledger가 실제 Host 경로로 연결된다. 기존 schema v9 운영 DB는 Host를 멈춘 뒤 명시적 offline v10 upgrade를 거쳐야 하며 자동 전환됐다고 간주하지 않는다. |
| 실제 Host canary 통과 | `gpt-5.6-terra` read-only 실행이 Host에서 `completed`와 controller `empty`로 수렴하고 terminal delivery claim 1건을 생성. 측정 usage input 12,226 / cached input 12,032 / output 11 |
| 실제 Store 정산 canary 통과 | Store pending → Host terminal → assistant completed + Usage 1건 → terminal ack 1건. 독립 실행에서 측정 usage input 12,506 / output 11 |
| 실제 cancel·Host crash 감사 통과 | 실제 Codex cancel 뒤 exact root orphan 0, 실제 Host 강제 종료 뒤 exact root orphan 0과 Broker service 생존 확인 |
| 설치 경계 통과 | Broker SHA-256 `BA2B1FA71EB1328E705A7D8DC569FCE62739C8C2749A4A6C708921FC1CC1D25E`; restricted service SID/DACL/remote rejection/client SID, bundle/addon ACL, synthetic lifecycle와 Host-exit orphan 0 재검증 |
| 개인 비서 기본 실행·명시적 원격 쓰기 | `npm run dev:agent-cloud` 자체가 launcher의 `-EnableCodexRuntime -EnableGitRuntime` opt-in을 전달해 Codex와 로컬 Coder worktree를 켠다. terminal, Forge와 원격 push는 별도 명시적 opt-in이며, 공개 start API와 silent legacy fallback은 없다 |
| AC-03A 최종 process audit 통과 | 현재 설치 hash의 실제 Codex Broker 강제 종료/서비스 재시작에서 `KILL_ON_JOB_CLOSE`, exact Runtime root/Broker orphan 0과 재시작 후 service boundary 정상 확인 |
| AC-03B Host-owned Shell Terminal 완료 | 설치/작업공간 Broker hash `8E92E54FAD1132728C93B3BA025CBA3E5AF3A8D0EF9CDE7D7060A706CB3A32FD` 일치. authenticated ConPTY canary, Host-owned 서로 다른 workspace 2세션, distinct PID, 동일 PID warm attach, 연속 output, secret redaction, controller empty 2건, restart 상태 보존/respawn 0, Host 강제 종료 exact orphan 0 통과. |
| AC-04/AC-05 Web→Host gate 통과 | schema v8 offline migration/rollback, actual local Git worktree/artifact, GitLab/GitHub mock conformance, approved Forge replay/webhook, durable DAG/routing/gate/retry/budget/usage/history/revision 통과. Ari JSON v4 `ForgeConnection` Registry와 Settings의 GitHub/GitLab 타입별 등록·서버 probe·DPAPI credential 저장·browser redaction을 추가. Settings 첫 화면은 Coder/workspace/Forge first-Work readiness를 같은 fail-closed 계약으로 표시하고 실제 편집기로 이동한다. 현재 운영 대상은 GitHub HTTPS parity다. 2026-08-04 GitLab HTTPS/public read, access token DPAPI 등록, authenticated probe와 exact R2 branch push·Draft MR #1 replay도 통과했다. full multi-Agent GitLab first Run과 credential expiry/revoke canary 전까지 production acceptance는 보류한다. 완료 Work는 Web에서 push와 Draft PR/MR의 exact R2 payload/hash를 각각 검토하며 Host가 connection revision과 DPAPI credential을 다시 확인한다. credential-isolated push는 workspace-relative private stage, attested Git executable, fixed HTTPS origin과 CAS lease를 사용한다. 실제 Host를 synthetic remote push 직후 종료한 canary에서 push 1회, 중복 0, restart `applied`, replay stable을 확인했다. Ari Web Work의 specialist 2명/verifier/Main synthesizer를 실제 Host RPC/SQLite Attempt로 3회 연속 완료하고 Host 재시작 history를 검증. 우측 패널은 ownership-bound no-store Host 원장에서 Agent/Provider/Model revision과 usage source를 표시하며 prompt/path/hash/fence를 노출하지 않음. 2026-07-27 실제 GitHub Draft PR #1을 exact R2 승인으로 생성하고 응답 유실 뒤 같은 idempotency replay가 외부 객체를 중복 생성하지 않음을 확인했다. 같은 날 실제 Registry의 All4land Research, Codex Terra Coder, Codex Luna Verifier, Codex Sol Main을 사용한 revision 9 Work Run도 `completed`로 수렴했고 Host 원장에 네 Attempt와 측정 token 64,003개가 정산됐다. 2026-07-28에는 실제 Terra Coder가 Host worktree에 산출물 한 개를 commit하고 명시적/독립 Luna Verifier가 관리 workspace의 내용·hash·byte count·commit을 검증해 `completed / passed`로 수렴했다. 2026-07-29에는 재부팅 복구 뒤 실제 All4land Research, Terra Coder, Luna Verifier, Sol Main을 사용한 같은 Run의 Host commit을 exact R2 두 단계로 GitHub branch에 push하고 Draft PR #2를 생성했으며, 원격 head 일치와 idempotent replay 중복 0을 확인했다. 2026-08-04에는 GitLab branch SHA와 Draft MR #1 source SHA가 일치하고 push/MR 각각의 replay가 같은 action/version으로 수렴하며 source branch MR 1건을 유지하는 것도 확인했다. 실제 외부 mutation 직후 Host-crash 결합 canary는 아직 보류다. |
| AC-07B loopback 관리 기반 통과 | Agent Host schema v9와 v8→v9 offline backup/migration/rollback, hash-only device/session journal, redacted inventory RPC, version-fenced idempotent device revoke를 구현했다. same-origin loopback 관리 API와 Settings에서 장치·세션·capability를 조회하고 장치와 모든 active session을 원자적으로 폐기한다. desktop/tablet/mobile UI와 접근성을 검증했다. WebAuthn pairing, TLS/private overlay, CSRF/rate-limit, WebSocket epoch disconnect와 mobile PWA가 없으므로 remote bind는 계속 비활성이다. |
| AC-07 코드 기준선 | ES256 WebAuthn과 short-lived hash-only session, 최소 remote projection, raw-answer 비저장 clarification gate, authenticated WebSocket epoch revoke, Inbox/R1/Run/diff/artifact PWA 및 private TLS/overlay startup gate를 연결했다. 자동화된 보안·반응형 E2E는 통과했으며 기본 listener는 loopback-only다. 실제 Windows Hello·외부 모바일·사설 TLS revoke canary와 일반 remote bind 승인은 보류한다. |
| AC-08 Custom Agent Platform | schema v1 manifest/review, content-addressed staging, Host-owned immutable catalog, 평가 통과 default와 exact dispatch, Agent Studio, Ed25519 Publisher·Tool/MCP registry, 팀/Project template을 연결했다. package/model/runtime/예산 정책과 project digest pin은 신규 Run snapshot에 고정되고 rollback은 기존 Run을 바꾸지 않는다. |
| AC-09 Managed Tools & Browser | **완료**. set-only credential, MCP HTTPS/stdio probe·invocation, exact approval, cancel/restart stale 방지, production Browser session/artifact, Agent Studio와 Tools & Browser Workbench를 연결했다. package-bound Work와 R0 Chat의 실제 Codex Tool round-trip을 각각 3회 완료했다. 보호 MCP bundle/native Job Object는 실제 probe/invoke와 cancel/Host-crash orphan 0을 통과했다. Browser도 실제 Chromium navigation/capture, Host-crash descendant orphan 0, DPAPI cookie request와 safe DOM/SQLite/artifact/argv/ciphertext leak 0을 통과했다. |
| AC-10 Scheduled Assistant | **부분 충족**. one-off/daily/weekly·DST-safe durable dispatch, precomposed mock Work, Host 알림과 Web Inbox/Settings에 이어 Schedule 목록/상세/이력과 paused-first 생성·수정·활성화(재개)·일시정지·보관·복원을 연결했다. 저장 전 preview는 `{trigger}`만 private read-only RPC로 보내 Host 시각 기준 다음 실행을 계산한다. 신규 composition v2는 캡처 시점의 Agent·Provider/Runtime·model 표시 이름과 exact revision을 함께 동결하며, 상세 화면만 내부 ID·hash·request/path 없는 요약을 표시한다. 기존 v1은 재작성하지 않고 `기존 예약 · 이름 요약 없음`으로 구분한다. 일반 수정은 frozen 구성을 유지하고, paused 상태에서 사용자가 명시적으로 재고정을 선택한 경우에만 서버가 현재 등록·평가된 Main/Verifier/전문 Agent와 모델 revision을 새 composition으로 교체한다. 활성화 이력은 durable event sequence에서 최초/재개 회차, 직전 pause 원인·버전·시각과 exact source version을 도출하고 모든 이전 segment와 aggregate version 1..N 연속성·유일성을 검증한다. S7 복원은 archived→paused 전이만 허용하고 trigger/request/frozen composition/마지막 실행 metadata를 보존하며, 현재 Project/Thread scope를 서버가 재캡처한다. 복원 자체는 `nextRunAt` 계산과 queue 생성을 하지 않는다. `restored` history schema v3와 복원 후 활성화의 archive-restore provenance v2는 보관/복원 쌍을 포함한 전체 lifecycle integrity를 검증해 안전한 공개 이력으로 투영한다. AC-10G-3에서는 schema v10 partial index와 summary + 요청 activation detail만 반환하는 bounded query로 S6의 unrelated global outbox scan과 전체 activation 결과 materialization을 제거했다. 600회 활성화의 `limit=1` provenance 결과는 2행이고, unrelated outbox 100,000건을 포함한 실제 SQL plan은 head/cursor/provenance 모두 index `SEARCH`, global scan 0이다. Web은 원문을 write-only binary staging으로만 전달하며 expected version·operation intent·idempotency replay로 fence한다. AC-10G-1은 DB별 request sidecar namespace, durable stage lease와 reference-aware GC를 제공한다. AC-10G-2는 Schedule에 content-free Project/Thread scope generation/hash를 고정하고 due dispatch에서 재검증한다. Project/Thread/workspace lifecycle mutation은 Host prepare → Store CAS → Host commit으로 수행하며 dependency·overlap을 차단하고, startup은 pending operation을 exact source/target에서만 복구한 뒤 만료 임시 Thread를 fenced purge한다. exact offline v9→v10 upgrade/rollback은 source/target fingerprint, manifest와 byte identity를 검증하고 owned no-replace hard-link publication으로 외부 race path를 덮어쓰거나 삭제하지 않는다. 다만 hard-kill 뒤 stale lock/link-gap 자동 복구, 실제 Provider 운영 결합과 clock/budget/secret/accessibility 장기 canary가 없으므로 AC-10 전체 완료로 판정하지 않는다. |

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
