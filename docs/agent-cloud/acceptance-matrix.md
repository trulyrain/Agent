# Ari Agent Cloud 수용 기준

## 완료 판정 원칙

- 문서 또는 UI가 존재하는 것만으로 완료로 판정하지 않는다.
- 각 항목은 자동 test, failure-injection test, 또는 재현 가능한 수동 test의 evidence가 있어야 한다.
- Critical 항목 하나라도 실패하면 해당 단계와 후속 단계를 완료로 표시하지 않는다.
- 외부 action은 성공 경로보다 cancel, timeout, crash, retry에서 중복되지 않는지가 더 중요하다.
- terminal 복원은 실제 process 재연결과 화면 history 복원을 구분해서 판정한다.
- telemetry가 없는 usage는 `unavailable`이어야 하며 임의 숫자를 만들면 실패다.

## 단계 gate

| ID | 단계 | Critical 수용 기준 | Evidence |
|---|---|---|---|
| G0-01 | Phase 1 | 기존 Terra Phase 1 acceptance 미충족 0개 | Phase 1 final report |
| G0-02 | 기준선 | 현재 dirty 변경 정리, baseline commit/tag, backup/restore 성공 | Git ref, restore log |
| AC00-01 | 환경 | Node/Git/CLI/LLM/Forge availability와 version을 side-effect 없이 probe | compatibility report |
| AC00-02 | Orca PoC | exact version/schema 협상; start/send/cancel/attach/resume/crash 결과 기록 | PoC test log |
| AC00-03 | fallback | Orca 및 모든 optional CLI가 없어도 Ari Chat 정상 | automated test |
| AC01-01 | registry | Provider/Model/Runtime/Agent/Session이 별도 versioned object | schema/contract test |
| AC01-02 | snapshot | 모든 Run이 requested/resolved model, runtime, agent/policy version을 고정 | DB assertion |
| AC01-03 | capability | unsupported model/reasoning/tool 조합을 dispatch 전 거부 | negative test |
| AC01-04 | partial health | provider 하나가 timeout이어도 나머지 catalog가 반환 | fault test |
| AC01-05 | settings CRUD | Provider/Model/Runtime/Agent를 별도 객체로 생성·수정·disable하고 raw secret을 반환하지 않음 | API/component/E2E test |
| AC01-06 | CLI detection | Codex/Gemini/Claude Code/Antigravity가 개별 probe되며 하나의 실패가 catalog 전체를 중단하지 않음 | compatibility fixture |
| AC01-07 | model reasoning | model별 지원 reasoning만 선택·저장·dispatch되고 unsupported 조합은 400/409로 거부 | contract/E2E test |
| AC01-08 | workspace boundary | 상대경로 traversal, symlink/junction escape, ADS/device/UNC 경로가 root 밖 파일을 읽지 못함 | security negative test |
| AC01-09 | read-only files | linked folder는 기본 read-only이고 tree/text/image/PDF preview가 크기·MIME 제한을 지킴 | API/E2E test |
| AC01-10 | preview tabs | 여러 파일 preview tab의 선택·닫기·복원이 Project/workspace를 교차 오염하지 않음 | component/E2E test |
| AC01-11 | migration | 기존 env provider/model 선택과 workspace 없는 Project가 손실 없이 왕복·재시작됨 | migration/restart test |
| AC02-01 | sole writer | 동시에 시작한 두 Host 중 하나만 scheduler lease 소유 | concurrency test |
| AC02-02 | atomicity | 상태 전이와 outbox 사이 crash에도 유실/중복 0 | failure injection |
| AC02-03 | idempotency | 같은 command/event 10회 전달 시 외부 state transition 1회 | replay test |
| AC02-04 | migration | JSON -> SQLite dry-run checksum 일치, rollback 후 원본 정상 | migration report |
| AC02-05 | gateway restart | Web Gateway 재시작 중 Run과 Agent process 유지 | end-to-end test |
| AC02-06 | secret store | credential 원문은 set-only로 OS secret store에 저장되고 browser 응답/DB/log/argv에서 0건 | secret canary scan |
| AC02-07 | provider activation | Settings에서 저장한 ready API Provider가 재시작 없이 실제 adapter로 호출됨 | adapter/E2E test |
| AC02-08 | model discovery | provider 하나의 실패와 빈 catalog가 다른 catalog/Chat을 중단하지 않고 수동 model 검증도 가능 | fault/conformance test |
| AC02-09 | immutable mode | 생성된 Thread의 Chat/Work mode 변경이 store/API/UI에서 모두 불가능 | migration/API/E2E test |
| AC02-10 | exact Chat dispatch | 선택한 Provider/model/reasoning과 실제 adapter·ExecutionSnapshot이 10회 연속 일치 | call audit assertion |
| AC03-01 | parallel PTY | 서로 다른 workspace에서 terminal/Agent 2개 동시 실행 | E2E recording/log |
| AC03-02 | warm attach | browser refresh 뒤 동일 PID/PTY와 누락 없는 output 재연결 | sequence assertion |
| AC03-03 | cold restore | Host/PC 종료 후 history-only, interrupted, resumable을 오표시하지 않음 | recovery test |
| AC03-04 | backpressure | slow client에서도 다른 terminal, heartbeat, scheduler 지연 한도 내 | load test |
| AC03-05 | process kill | cancel/terminate 뒤 child process와 handle orphan 0 | process audit |
| AC03-06 | redaction | secret canary가 browser event, terminal log, server log에 없음 | secret scan |
| AC03-07 | CLI dispatch | 활성 Codex/Gemini CLI/Claude Code/Antigravity가 독립 canary를 실제 실행하고 runtime/model revision을 기록 | runtime conformance/E2E |
| AC03-08 | terminal settlement | generic outbox publish 여부와 무관하게 consumer별 claim 뒤 Store assistant/Usage commit을 먼저 하고 exact ack하며 crash/replay 10회에도 누락·중복 0 | failure injection/restart test |
| AC03-09 | spawn closure | 검증된 immutable executable bundle만 spawn되고 Host crash/cancel 뒤 Job descendant와 controller handle orphan 0 | native process/handle audit |

AC03-05/08/09의 AC-03A Codex slice는 2026-07-23 설치 서비스에서 실제 Codex
launch/data/exit-ACK, cancel orphan 0, Host 강제 종료 orphan 0, controller empty,
Store pending → assistant/Usage → terminal ack와 현재 Broker hash의 실제 Codex
Broker 강제 종료/서비스 재시작 orphan 0을 통과했다. AC-03A는 완료다. 다만
AC03-07의 Gemini/Claude/Antigravity parity, PTY와 다른 Runtime 전체는 후속
AC-03 범위이므로 AC-03 전체 완료를 의미하지 않는다.

AC03-01~06/09의 AC-03B Shell Terminal slice는 2026-07-25 설치 Broker hash
`8E92E54FAD1132728C93B3BA025CBA3E5AF3A8D0EF9CDE7D7060A706CB3A32FD`에서
서로 다른 workspace 2세션·distinct PID, 동일 PID warm attach와 연속 output,
restart 상태 보존/자동 respawn 0, secret redaction, terminate controller empty,
Host 강제 종료 exact root orphan 0을 통과했다. CLI parity 전체인 AC03-07은
후속 adapter 범위다.
| AC04-01 | worktree isolation | 동일 repo 3개 attempt의 변경/branch/cwd가 섞이지 않음 | Git assertions |
| AC04-02 | ownership delete | main/external/nested/dirty worktree의 위험 삭제 전부 거부 | destructive negative test |
| AC04-03 | base drift | stale base를 감지하고 policy에 따라 stop/rebase/replan | integration test |
| AC04-04 | credential boundary | Agent environment/argv/files에 remote credential 없음 | process/env scan |
| AC04-05 | GitLab read | repo/branch/issue/MR/approval/pipeline/job을 self-managed와 GitLab.com 계약으로 조회 | conformance test |
| AC04-06 | approved write | 승인된 payload만 push/draft MR/comment/check action 수행 | audit + remote state |
| AC04-07 | protected action | protected branch push/merge/deploy/delete가 R3 승인 없이 0건 | negative test |
| AC04-08 | webhook | 잘못된 서명/오래된 timestamp/replay 거부; 동일 delivery 10회 전이 1회 | webhook test |
| AC04-09 | crash after push | push 직후 Host kill/restart에도 branch/MR 중복 생성 0 | failure injection |
| AC04-10 | GitHub parity | 같은 Forge suite로 Issue/PR/Checks mapping 통과 | conformance report |
| AC05-01 | plan validity | cycle, missing dependency, cross-Run reference, invalid grant 거부 | property/negative test |
| AC05-02 | routing | capability/privacy/budget/quota hard constraint를 절대 위반하지 않음 | routing matrix |
| AC05-03 | stale completion | 이전 attempt/dispatch/session/epoch의 완료가 Task 상태를 변경하지 않음 | replay test |
| AC05-04 | failure recovery | Agent failure 후 허용된 runtime으로 재배정하고 evidence 유지 | E2E test |
| AC05-05 | decision gate | gate가 열린 동안 downstream action 0, resolve 후 정확히 1회 진행 | state assertion |
| AC05-06 | first Run | 등록된 Research provider(All4land 또는 local-only) 조사 + Codex 구현 + verifier + GitLab draft MR 전체 흐름 | acceptance run |
| AC05-07 | usage | 성공/실패/fallback/cancel attempt 모두 source와 함께 기록 | usage audit |
| AC05-08 | budget | 예약+누적 budget 100%에서 다음 model/tool/remote action 차단 | boundary test |
| AC05-09 | Agent model policy | manual 선택은 정확한 model을, auto 선택은 hard constraint를 만족하는 결정론적 model을 사용 | routing replay matrix |
| AC05-10 | Main decision | Work의 direct/delegate/clarify/approval 분기가 schema 검증되고 Chat은 하위 Agent를 dispatch하지 않음 | contract/negative test |
| AC05-11 | conversation history | 이전 대화 선택 시 해당 Run/Task/Attempt/Agent session만 복원되고 다른 대화 혼입 0 | context-switch E2E |
| AC05-12 | revision result | 수정 지시가 이전 Run을 덮어쓰지 않고 연결된 새 revision Run과 최종 합성을 생성 | lineage assertion |
| AC06-01 | pane tree | tab 이동, 가로/세로 split, merge, resize, maximize, restore | component/E2E test |
| AC06-02 | keyboard | 핵심 terminal/Inbox/Review 흐름을 mouse 없이 완료 | accessibility run |
| AC06-03 | state clarity | running/waiting/approval/failed/recovery가 색상 외 label/icon/text로 구분 | UI audit |
| AC06-04 | responsive | 360px, 768px, desktop에서 blocking overflow와 겹침 0 | visual test |
| AC06-05 | context | Project/Conversation/Run/Workspace를 전환해도 잘못된 history/terminal 혼합 0 | E2E test |
| AC06-06 | provider wizard | API/CLI type별 입력·probe·model sync·실패 수정 흐름을 keyboard로 완료 | component/E2E/a11y |
| AC06-07 | Agent editor | built-in/custom 역할과 manual/auto 모델 정책을 생성·version·disable·rollback | component/E2E test |
| AC06-08 | mode UX | 새 대화에서만 Chat/Work를 선택하고 기존 대화에는 잠긴 mode가 명확히 표시 | E2E/a11y audit |
| AC06-09 | Agent provenance | 우측 panel에서 모든 Agent의 역할, Provider/runtime/model/reasoning/status/elapsed/usage source 확인 | UI/data assertion |

## AC-06 Beta 판정

2026-07-29 기준 AC06-01~09는
`tests/e2e/agent-cloud-web-ide.spec.ts`와 기존 baseline/feedback/Phase 1,
Files, Registry 회귀에서 통과했다. 전용 시나리오는 desktop 기능 5건과
desktop/tablet/mobile 반응형 3건으로 7 passed였고, 기존 회귀 45건도
모두 통과했다. 실제 Host-owned Terminal canary는 서로 다른 process 2개,
동일 process warm attach, 연속 output, secret redaction, restart 상태 보존,
automatic respawn 0과 controller empty 2건을 확인했다.

따라서 AC-06 Web Agent IDE는 **Beta 완료**다. Browser Lab은 arbitrary
iframe으로 대체하지 않고 managed browser runtime 후속 acceptance로 남긴다.
이 AC-06 판정 당시 AC-07 원격 공개와 AC-08 Agent marketplace는 완료되지 않았으며,
Gemini/Claude/Antigravity CLI parity와 HTTP-only GitLab 외부 canary가
완료된 것으로 보지 않는다. 상세 evidence와 rollback은
[AC-06 Beta 완료 보고서](./ac06-web-agent-ide-beta-report.md)를 따른다.

## AC-04/AC-05 현재 판정

2026-07-27 기준 AC04-01~05/07~08/10과
AC05-01~05/07~12는 local integration 또는 격리 conformance를 통과했다.
AC-05의 Ari Web 경로도 specialist 2명, verifier, Main synthesizer를 Host
Attempt로 실제 예약·정산하고 3회 연속 완료했으며, revision과 Host 재시작
대화 이력을 검증했다. Run별 Host 원장은 Web Run의 project/thread/run
ownership을 재검증하는 no-store allowlist API와 우측 실행 패널에 연결됐고,
다른 Run 혼입 및 prompt/path/hash/fence 노출을 fail-closed 시험으로 차단했다.
실제 remote canary의 선행 조건인 versioned ForgeConnection Registry,
GitHub/GitLab 타입별 Settings 등록·편집, 서버 인증 probe, Windows DPAPI
credential 저장과 browser redaction도 구현하고 회귀 검증했다. 완료 Work의
exact R2 payload/hash를 검토하고 승인하는 Web UI와 Host-owned
`forge.action.execute/get` RPC도 연결했으며, Host가 exact connection
revision과 credential을 재검증한다. credential-isolated Git push도
workspace-relative private stage, attested Git executable, fixed-origin
credential child와 CAS lease로 연결했고 기본은 명시 opt-in 전까지 비활성이다.
AC04-06은 실제 GitHub Draft PR #1 생성과 exact payload/idempotency replay
중복 0을 통과했다. 최초 Web 응답이 503으로 유실된 뒤에도 Host 저널은
`applied`였고, 동일 action/idempotency 재호출은 HTTP 200과 같은 외부 객체
`#1`을 반환했다. 실제 Registry의 All4land Research와 Codex Terra Coder를
독립 병렬 실행하고 Codex Luna Verifier, Codex Sol Main을 순서대로 거친
revision 9 Work Run `234071a4-cd60-46e0-9366-c895def61f05`도 `completed`로
수렴했다. Host 원장은 네 Attempt 모두 `completed`, 측정 token 합계 64,003개,
cost telemetry는 미제공으로 기록했다.

Coder 산출물 경계는 이후 보강했다. `git-worktree` 권한은 Coder 역할에만
저장할 수 있고, 같은 Project의 ready managed workspace와 read-only source
binding이 모두 없으면 dispatch/preflight가 fail closed한다. 격리 통합
테스트에서 strict JSON Coder 제안을 authenticated Host RPC로 실제 임시 Git
Attempt worktree에 commit하고 clean status·commit trailer·artifact hash와
관리 workspace 미리보기를 확인했다. Verifier에는 exact
`worktrees/attempts/<attemptId>/<artifact.path>` provenance만 전달된다.
2026-07-28 실제 Codex canary Run
`2db162d3-fc1a-4627-af13-473635171c0c`에서는 Terra Coder가 Host Attempt
worktree에 83바이트 Markdown 한 개를 commit했고, 관리 workspace 재읽기
SHA-256/byte count와 commit provenance를 명시적 Luna Verifier 및 독립
Luna Verifier가 확인해 `completed / passed`로 수렴했다. 원본 checkout,
remote, push와 PR 상태 변경은 0건이다.
Settings 첫 화면은 이 운영 전 조건 중 Coder exact binding,
system-managed+read-only source workspace, ready Forge credential을
3개 readiness 항목으로 표시하고 각각의 실제 설정 화면으로 이동한다.
현재 운영 target은 기존 GitHub HTTPS 연결이다. 2026-08-04 self-managed
GitLab의 HTTPS/public read, token DPAPI 등록, authenticated probe와 exact R2
branch push·Draft MR #1 replay는 통과했다. 다만 full multi-Agent GitLab
first Run과 credential expiry/revoke canary 전까지 production acceptance는
보류한다.
2026-07-29 재부팅 복구 canary에서는 stale RuntimeSession을 자동 재실행하지
않고 controller/orphan 0으로 정규화한 뒤, 실제 All4land Research,
Codex Terra Coder, Luna verifier 두 단계와 Sol synthesizer를 거친 Run
`c478a3d6-45bb-4025-b2d7-72fcb126384c`가 완료됐다. Host-owned isolated
worktree의 단일 4,099바이트 artifact는 worktree, content-addressed blob과
Git commit에서 동일 SHA-256으로 재검증됐다. 이후 같은 Run과 Host commit
`2770e78d4f322e3fedd92998b7dc19d49c97da2e`을 별도 exact R2 승인 두 건으로
GitHub branch push와
[Draft PR #2](https://github.com/trulyrain/Agent/pull/2)에 연결했다.
원격 branch/PR head가 exact commit과 일치하고 Push/PR 각각의 동일
idempotency replay 및 같은 head PR 조회에서 duplicate external action
0건을 확인했다.
workspace root path는 browser projection에 포함되지 않으며
desktop/tablet/mobile 레이아웃과 접근성 회귀를 통과했다. 이 UI는 blocker를
해결하거나 외부 canary를 대신하지 않는다. 2026-07-28 실제 Registry에서는
Coder v3의 Codex `gpt-5.6-terra` + `git-worktree`, 동일 Project의
managed/source binding, ready GitHub connection이 모두 확인되어 GitHub
parity preflight가 blocker 0으로 통과했다.
AC04-09는 실제 Agent Host를 remote push 직후 강제 종료하는 격리 failure
injection에서 remote push 1회, 중복 0, 재시작 후 `applied`, replay stable,
credential/path RPC 노출 0으로 통과했다. Forge Web은 push와 Draft 변경
요청을 각각 별도 exact R2로 승인하며 desktop/tablet/mobile E2E를 통과했다.

현재 개인 배포의 GitHub parity 기준에서는 AC04-06 approved write와
AC05-06의 Research→Coder→Verifier→Main→push→Draft PR 흐름이 실제
remote state로 통과했다. 2026-08-04 GitLab canary에서도 configured HTTPS
origin과 DPAPI token을 사용해 branch SHA 일치, Draft MR #1, push/MR 각각의
동일 action/version replay와 source branch MR 1건을 확인했다. 다만 full
multi-Agent GitLab first Run은 아직 수행하지 않았고, 실제 GitHub 또는 GitLab
mutation 직후 Host를 강제 종료하는 외부
failure injection은 synthetic remote crash/restart 및 실제 GitHub replay와
분리되어 있다. 따라서 AC-04와 AC-05 전체 production acceptance는 아직
완료로 표시하지 않는다. 상세 evidence와 운영 전 절차는
[AC-04/AC-05 구현 보고서](./ac04-ac05-implementation-report.md)를 따른다.

2026-08-09에는 실제 Antigravity `gemini-3.6-flash-high` Research Agent,
Codex Luna Verifier와 Codex Sol Main을 사용한 공식 출처 조사 Work가
`completed / passed`로 수렴했다. Web evidence 판정, 중복 Main synthesis
Task 제거, Host terminal ledger polling과 Agent 이름/역할 표시 회귀를
추가하고 전체 `npm run check`와 집중 Web IDE E2E를 통과했다. 이는
AC05-01~05/07~12의 mixed-provider 근거를 보강하지만, 위 Forge credential
expiry/revoke 및 외부 mutation 직후 crash 보류 항목을 대체하지 않는다.

2026-08-10에는 전용 Planning Agent의 초기 plan·clarification·revision 라우팅과
Main Agent 최종 synthesis 분리를 추가했다. Run public projection은 두 Agent의 exact
revision/provider/model/reasoning만 노출하고 Runtime/workspace/credential metadata는
제외한다. 전용 Agent가 등록됐지만 실행 불가능한 경우의 silent Main fallback은 금지한다.
| AC07-01 | unauthorized | 미인증/폐기 device가 metadata, transcript, file, action에 접근 0 | security test |
| AC07-02 | revoke | device revoke 즉시 기존 token/WebSocket 모두 종료 | E2E security test |
| AC07-03 | remote policy | 원격 `전체 권한`이 local/R3 제한을 우회하지 않음 | policy test |
| AC07-04 | mobile | Inbox 확인, 질문 답변, 승인/거절, Run/diff 조회 가능 | mobile E2E |
| AC08-01 | versioning | Agent 변경 시 새 version/snapshot 생성, 기존 Run 불변 | data test |
| AC08-02 | capability | custom Agent의 미승인 tool/secret/network 요청을 실행 전 차단 | negative test |
| AC08-03 | rollback | default version rollback 후 신규 Run만 변경되고 기존 Run은 재현 가능 | E2E test |

## AC-08 최종 판정

2026-08-02 기준 AC08-01~03을 모두 통과로 판정한다.

- **AC08-01 통과:** publish마다 immutable AgentDefinition/package version을 만들고
  선택 시 exact Agent revision과 package digest를 RunTask metadata에 snapshot한다.
  Project template binding은 export/import와 restart round-trip에서도 유지된다.
- **AC08-02 통과:** 미등록 Tool/Runtime/secret/network/workspace/risk, 변조된 file/hash,
  미검증 서명, 평가 전 후보와 Host-unavailable package는 모델·도구 실행 전에
  fail closed한다. package 선언은 실제 grant나 설치로 승격되지 않는다.
- **AC08-03 통과:** 평가를 통과한 default만 승격/rollback 가능하다. global default가
  바뀌면 신규 unpinned Run만 새 digest를 사용하고 기존 RunTask 및 project-pinned Run은
  원래 digest와 Agent revision을 유지한다.

Host catalog/capability/template의 CAS·idempotency·restart, Ed25519 drift 부정 테스트,
evaluation terminal replay, usage ledger, Agent Studio 360/768/desktop 접근성 검증도
통과했다. 상세 범위와 운영상 보류 항목은
[AC-08 최종 구현 보고서](./ac08-final-report.md)를 따른다.

## AC-07B 중간 판정

2026-07-29 기준 AC07-01~04의 최종 원격 acceptance를 완료로 표시하지 않는다.
다만 그 선행 기반인 schema v9 offline migration/rollback, hash-only
device/session journal, redacted Host RPC, same-origin loopback inventory,
version-fenced idempotent device/session revoke와 Settings 관리 UI는 통과했다.
UI는 360px, 768px, desktop에서 blocking overflow와 serious/critical
accessibility violation 0을 확인했다.

WebAuthn assertion, TLS/private overlay, CSRF/rate-limit, authenticated remote
projection, WebSocket revoke와 mobile Inbox/approval/diff가 남아 있으므로
`remoteBindEnabled=false`다. loopback 관리 API를 AC07-01의 remote
authentication 증거로 사용하지 않는다.

### AC-07C1 중간 판정

2026-08-01 기준 WebAuthn ES256 registration/assertion, exact loopback RP binding,
실패 포함 one-shot challenge, hash-only short-lived session, HttpOnly bearer,
double-submit CSRF와 token rotation을 Host 경계에 연결했다. 브라우저 ceremony는
desktop/tablet/mobile mock WebAuthn E2E를 통과했다. 실제 Windows Hello canary,
TLS/private overlay, 최소 remote projection, WebSocket epoch disconnect와 PWA가
남았으므로 AC07-01~04를 완료로 변경하지 않는다.

### AC-07C2 중간 판정

2026-08-01 기준 Agent Host가 token hash와 operation을 기준으로 세션·device
epoch·capability·origin·CSRF 및 local-only 강제 정책을 판정한다. 허용된 세션은
absolute expiry를 넘지 않는 15분 idle sliding과 hash-only 감사를 같은 Host
transaction에 기록한다. dedicated loopback API의 Inbox/Run/R1 승인·거절과
artifact metadata projection은 미인증·권한 누락·CSRF 실패 시 Store를 읽거나
변경하지 않고 fail closed한다.

이는 AC07-01/03의 일부 부정 근거일 뿐이다. revoke 뒤 열린 WebSocket 종료,
질문 응답·실제 diff를 포함한 mobile PWA와 TLS/private overlay canary가 없으므로
AC07-01~04 전체와 remote bind는 계속 미완료다.

### AC-07C3a 중간 판정

2026-08-01 기준 remote `diff:read`는 Host-owned worktree의 exact provenance와
source repository 재-attestation을 통과한 committed base→head numstat만 반환한다.
absolute path, patch hunk, file content, Provider/Model metadata는 응답 계약에 없고,
unsafe path·head drift·base ancestry·Run ownership 불일치는 fail closed한다.

이 결과는 AC07-04의 Run/diff 조회 기반 중 diff metadata 부분만 충족한다. 질문
답변, mobile UI, WebSocket revoke와 실제 TLS/private remote canary가 없으므로
AC07-01~04 전체 완료 판정은 변경하지 않는다.

### AC-07 Final 후보 판정

2026-08-01 기준 clarification 답변의 비저장 경계, 인증 WebSocket의 epoch 재검증과
revoke close, mobile PWA, private TLS/overlay startup gate 및 one-shot pairing
invitation까지 코드 기준선에 연결했다. 격리 통합 테스트와 mock WebAuthn 기반
desktop/tablet/360px PWA E2E에서 다음을 확인했다.

- 미인증·폐기·권한 누락 요청은 projection과 Store mutation 전에 거절
- 질문 답변 원문은 durable store와 browser 응답에 남지 않음
- synthetic revoke 뒤 WebSocket close code `4001`
- 질문 답변, R1 승인·거절, Run/diff/artifact metadata 조회
- serious/critical accessibility violation과 horizontal overflow 0
- remote listener 기본 비활성, public CIDR·HTTP·인증서 불일치·장시간 canary 거절

AC07-03의 강제 원격 제한과 AC07-04의 UI 기능은 자동화 기준선을 충족한다.
그러나 AC07-01/02/04의 최종 운영 판정에는 실제 Windows Hello 등록, 별도 모바일
장치의 사설 TLS 접속, revoke 뒤 실제 token/WebSocket 차단과 canary 만료 후 listener
종료 증거가 필요하다. 이 외부 canary 전에는 표 전체를 완료로 표시하지 않고
`remote bind 비활성`을 기본값으로 유지한다.

## AC-09 Managed Tools & Browser Runtime

| ID | 기준 | 현재 판정 |
|---|---|---|
| AC09-01 | managed runtime이 exact capability revision, command reference 또는 HTTPS origin에 결합되고 drift를 거절한다 | AC-09A 충족 |
| AC09-02 | 새/수정 runtime은 probe 전 dispatch 불가이며 browser가 readiness를 위조하지 못한다 | AC-09A 충족 |
| AC09-03 | raw credential은 set-only OS 저장소 경계를 따르고 browser/Host state/log에 반환되지 않는다 | 코드·격리 테스트 충족 |
| AC09-04 | MCP process/network probe가 bounded, partial-health, redirect/TLS/origin 정책을 따른다 | 충족: HTTPS 정책과 stdio protected catalog/bundle·native channel, 실제 설치 probe 1회 및 invoke 3회 통과 |
| AC09-05 | invocation이 Run/Task/Attempt/package/runtime/policy/approval에 durable하게 결합된다 | 코드·격리 테스트 충족 |
| AC09-06 | cancel/restart/crash에서 duplicate 0, stale settlement 0, orphan 0이다 | 충족: cancel/restart/stale와 실제 stdio cancel/Host-crash exact root·Job descendant orphan 0, crash 후 service boundary ready |
| AC09-07 | managed Browser가 origin/session/credential/artifact 경계를 지킨다 | 충족: production adapter·실제 navigation/capture·origin/redaction·Host crash descendant 3/orphan 0과 DPAPI cookie 실제 Chromium request canary 통과 |
| AC09-08 | Agent 진행 UI가 실제 Tool revision, 승인, 상태, 경과와 결과 artifact를 표시한다 | 충족: package-bound Work와 R0 Chat composition, 실제 Codex 각 3회, 요청별 usage, result/private read, exact operation allowlist와 답변→ledger UI |
| AC09-09 | desktop/tablet/360px 접근성·focus·overflow와 secret canary 전체 gate를 통과한다 | 충족: UI E2E, Work/Chat Tool SQLite/artifact 0건, MCP credential output 0, Browser Host-crash orphan 0, Browser cookie safe DOM/SQLite/artifact/argv/DPAPI ciphertext leak 0 |

runtime은 구성만으로 실행 가능하다고 표시하지 않는다. credential/probe/activate가
모두 exact revision에서 통과한 개별 HTTPS runtime만 `dispatchReady=true`가 된다.
2026-08-02 실제 운영 canary evidence까지 확보해 AC-09 전체를 완료 판정한다.

## AC-10 Scheduled Assistant

| ID | 기준 | 현재 판정 |
|---|---|---|
| AC10-01 | Schedule이 versioned Host aggregate이며 raw 업무 지시 대신 검증된 immutable blob과 hash/count/reference만 보존한다 | 충족(AC-10A/B + AC-10G-1/G-8A): SQLite byte scan 원문 누출 0. DB lineage UUID별 namespace와 owner marker, 15분 stage lease, 모든 persisted Schedule aggregate 및 queued/running dispatch·execution job reference-aware GC를 제공한다. DB 이동은 lineage namespace를 유지하고 같은 경로의 새 DB는 격리한다. legacy/path-hash root에서는 DB-referenced blob만 검증 복사하며 원본은 보존한다. |
| AC10-02 | one-off/daily/weekly가 IANA timezone, DST gap/overlap과 strictly-after 경계를 결정론적으로 처리한다 | AC-10A 충족 |
| AC10-03 | activate/pause/archive/restore/exact occurrence가 expected version과 idempotency로 fenced 된다 | 코드·전체 gate 충족: AC-10A Host core와 AC-10F private RPC/Web action의 expected version, action-scoped idempotency, authoritative lost-response replay에 더해 AC-10G-2에서 Schedule create/update/activate가 exact Project/Thread scope generation/hash를 고정하고 due dispatch가 이를 transaction 안에서 재검증함을 확인했다. S7 restore는 completed replay를 scope recapture보다 먼저 확인하고 exact archived version에서만 server-recaptured open scope와 함께 `paused`로 원자 전이한다. 복원은 다음 실행 계산과 queue 생성을 하지 않는다. 현재 S7 트리의 전체 `npm run check`도 통과했다. |
| AC10-04 | due occurrence와 queue job 생성이 하나의 scheduler lease/epoch transaction이며 takeover 뒤 duplicate 0이다 | AC-10C 충족: 원자 rollback·stale epoch·takeover duplicate 0 및 Host heartbeat 검증 |
| AC10-05 | missed run, overlap, long-offline과 clock jump 정책이 실제 dispatch에서 지켜진다 | loopback 충족(AC-10C/G-9): grace skip/run-once, queued overlap에 더해 90회 daily dispatch, 매 회 backward pre-due probe, 7일 offline jump, 5회 DB restart와 epoch takeover에서 dispatch 90·중복 0 |
| AC10-06 | Schedule이 exact Project/Thread/Agent/model/policy/budget snapshot으로 Work를 시작한다 | 충족(AC-10D/G-2/G-8C/G-9/G-13 + 역할 parity): frozen package/Agent/owner/model/runtime/policy, immutable request, 실제 Provider 3-call과 budget hard stop을 확인했다. composition v3는 public/internal/confidential 민감도를 policy hash에 고정하고 모델 `maxSensitivity`, scope hash, Host task privacy class 및 실행 시점 Project와 다시 대조한다. 예약 전문 역할은 Research/Coder/Test/Architecture/Usage Monitoring/Deployment Readiness/Analyst를 지원하며 각 역할의 exact binding이 없으면 저장 전에 fail closed한다. legacy v1/v2는 internal로만 해석한다. |
| AC10-07 | 완료·실패·승인 필요 알림이 민감정보 없이 durable ledger와 quiet hours를 지킨다 | 충족(loopback Windows 사용자 로그온 범위, AC-10E + AC-10F Web + AC-10G-4/G-5/G-8B): durable ledger/browser와 page-independent desktop claim→display→ACK/defer를 유지한다. HMAC heartbeat/live PID와 fixed-copy Windows balloon adapter를 연결했고 실표시 canary가 통과했다. CurrentUser DPAPI bootstrap과 `\Ari\AgentCloud`/`\Ari\NotificationConsumer` Interactive/Limited 로그온 작업, protected DACL preflight도 green이다. machine service·로그오프 뒤 실행과 원격 Web Push는 범위 밖이다. |
| AC10-08 | Scheduled UI가 create/edit/pause/resume/archive/restore/history를 keyboard와 360/768/desktop에서 제공한다 | 충족: paused-first CRUD/복원, Host-clock preview, frozen summary/rebind, bounded provenance/history와 conflict recovery를 제공한다. 생성→상세 조회→명시적 재고정이 Research/Coder/Test/Architecture/Usage Monitoring/Deployment Readiness/Analyst 7개를 canonical 순서로 보존하고 빈 역할 집합을 차단함을 desktop/768/360 production Playwright로 검증했다. public/internal/confidential active Project를 표시하며 archived Project는 제외한다. |
| AC10-09 | restart/takeover/DST/budget/secret/accessibility 전체 canary가 통과한다 | loopback 충족(AC-10G-1~G-13): G-12 divergent data candidate 격리와 G-13 민감도 고정을 포함한 전체 gate는 247 files/1,784 tests 중 245 files·1,780 tests 통과, 2 files·4 tests skip이며 exact Host `0.4.12-ac10g12`/protocol v9/schema v11 restart도 green이다. custom server startup self-probe의 격리 production canary와 경고 없는 Next build, notification/Schedule Playwright 12/12, synthetic Forge crash/revoke와 실제 GitHub push 직후 Host-crash/reconcile/replay canary가 통과했다. 2026-08-10 CurrentUser authenticated stop/restart 실제 연속 2회도 3100/3210 listener·writer marker orphan 0과 exact production Web/Host 복구로 수렴했다. provider-side disposable token revoke와 AC-07 실제 원격은 판정 밖이다. |

AC-10A~G-13은 public/internal/confidential Project와 loopback 단일 사용자 배포의 운영 Scheduled
Work 범위에서 통과했다. 데이터 보유 divergent DB clone은 자동 병합하지 않고 명시적으로 격리한다.
현재 사용자 로그온 작업은 포함하지만 machine service·로그오프 뒤 실행 및 AC-07 실제 원격
알림·접속은 이 판정에 포함하지 않는다.
지원하지 않는 범위는 실행 가능한 것처럼 표시하지 않고 UI/API에서 fail closed해야 한다.

## 공통 보안 기준

다음은 모든 단계의 상시 Critical 조건이다.

- source, Git history, browser payload, log, argv에 secret 원문 없음
- workspace path는 canonical path와 symlink/junction resolution 후 정책 검사
- browser가 shell command를 직접 실행하거나 credential을 소유하지 않음
- Agent가 스스로 capability/approval grant를 확대하지 못함
- 모든 remote write에 user/project/run/action/payload hash audit 존재
- 승인 payload가 바뀌면 이전 승인은 무효
- `전체 권한`이라는 이름으로 protected branch, merge, deploy, delete, secret action의 강제 정책을 우회하지 않음
- worktree를 보안 sandbox라고 표시하지 않음
- remote bind는 AC-07 이전에 loopback 외 주소에서 거부

## 사용량·비용 기준

| 상황 | 표시 |
|---|---|
| provider가 token/cost 제공 | `provider_reported` |
| 공식 CLI JSONL이 usage 제공 | `cli_reported` |
| 명시된 방법으로 계산 | `estimated`, 방법과 confidence 포함 |
| 신뢰할 자료 없음 | `unavailable` |

구독 기반 CLI에서 USD 추가 비용을 알 수 없으면 0원으로 기록하지 않는다. token telemetry가 없으면 token도 0으로 기록하지 않는다. 0은 실제 보고된 0일 때만 사용한다.

## 첫 vertical slice 합격 조건

다음 시나리오가 한 번 성공하는 것이 아니라 세 번 연속 성공해야 한다. 두 번째 실행 중에는 Web Gateway를, 세 번째 실행 중에는 Agent Host를 의도적으로 재시작한다.

1. Git repository와 base SHA 선택
2. Main Agent가 plan/DAG 제안
3. 사용자 plan 승인
4. local LLM researcher와 Codex coding Agent 병렬 dispatch
5. 독립 worktree와 terminal 확인
6. 질문/위험 작업을 Inbox에서 처리
7. verifier가 acceptance, test, diff, secret scan 검증
8. 정확한 payload의 remote write 승인
9. GitLab draft MR과 pipeline 상태 생성/동기화
10. 최종 응답에 Agent/runtime/model/usage source/artifact/MR 링크 제공

합격 조건:

- 중복 branch/MR/comment/action 0
- 다른 Run 또는 worktree의 변경 혼입 0
- 오래된 dispatch가 완료시킨 Task 0
- 누락된 실패/fallback usage attempt 0
- log/browser/Git에 노출된 secret 0
- 재시작 후 수동 DB 수정 0

## 중단 조건

다음 중 하나가 발생하면 다음 단계를 시작하지 않는다.

- Phase 1 acceptance 미완료
- migration rollback 불가
- Agent process에 remote credential이 전달됨
- PTY/process orphan 또는 sequence loss 재현
- Run 간 Task/message/approval 교차 오염
- crash 뒤 외부 action 중복
- 승인 없이 protected remote action 실행
- secret redaction 실패
- optional adapter 실패가 core Chat을 중단
- 사용량 미제공 값을 0 또는 확정값으로 표현

## Interactive Work specialist 역할 확장

| ID | 기준 | 현재 판정 |
|---|---|---|
| ACW-ROLE-01 | planner가 `architect`와 `tester` task를 구조화 plan/clarification/revision에서 생성하고 서버가 같은 allowlist로 검증한다 | 충족: 세 planning schema와 runtime validation 동기화 |
| ACW-ROLE-02 | 역할별 현재 Agent revision/provider/model/reasoning을 승인 전 고정하고 실행·이력에 같은 provenance를 사용한다 | 충족: 기존 assignment/task/event/usage 계약 재사용 |
| ACW-ROLE-03 | 독립 Architecture/Test task가 concurrency gate 안에서 병렬 실행된다 | 충족: 격리 오케스트레이터 테스트에서 최대 동시 specialist 2 확인 |
| ACW-ROLE-04 | Test Agent는 직접 실행 증거 없이 명령/테스트 실행을 주장하지 않고 Architecture Agent는 구현 변경을 주장하지 않는다 | 충족: 역할별 system boundary와 회귀 테스트 추가 |
| ACW-ROLE-05 | Settings가 실행 가능한 두 역할과 복제 가능한 template을 제공하고 미지원 역할은 비활성 사유를 유지한다 | 해당 slice 충족: production UI에서 Test/Architecture template과 선택 가능 상태를 확인했다. 이후 Usage Monitor/Deployment Readiness는 별도 acceptance로 활성화됐다. |

이번 slice는 schema/DB migration, credential, 외부 Provider 호출, 사용자 Registry mutation을
수반하지 않는다. 집중 검증은 typecheck와 9 files / 91 tests가 통과했다. 승인된 production
build와 CurrentUser service 재활성화 뒤 exact Host/Web health 및 실제 Settings UI를 확인했다.

## Usage Monitoring Agent 역할 확장

| ID | 기준 | 현재 판정 |
|---|---|---|
| ACU-ROLE-01 | `usage-monitor`가 planning schema, runtime role, Provider manifest와 Registry에서 같은 실행 역할로 검증된다 | 코드 충족: Work plan/clarification/import/usage validator와 server-owned Runtime role 동기화 |
| ACU-ROLE-02 | snapshot은 요청 Project에 귀속되는 usage attempt만 포함하고 전역 probe·다른 Project·unscoped entry를 제외한다 | 코드 충족: Thread/Run/Task ownership 집합 기반 필터와 교차 Project 부정 테스트 |
| ACU-ROLE-03 | 미측정 token/cost를 0 또는 확정값으로 만들지 않고 breakdown을 bounded projection으로 제한한다 | 코드 충족: 측정 source가 없으면 총계 필드 생략, unavailable count 보존, provider/model/Agent 각 50행 제한 |
| ACU-ROLE-04 | Usage Monitoring Agent에 대화 이력, 원래 objective, 승인 피드백, dependency 결과, 경로와 내부 ID를 주입하지 않으며 snapshot 실패 시 Provider 전에 차단한다 | 코드 충족: 전용 content-free message 경계와 fail-closed 오케스트레이터 테스트 |
| ACU-ROLE-05 | Settings에서 복제 가능한 Usage Monitoring template과 실행 가능 역할을 제공한다 | 충족: production Settings에서 template, 선택 가능한 `usage-monitor`, 실제 실행 연결 설명과 활성 등록 버튼 확인. 저장 없이 Registry mutation 0 |

이번 slice는 schema/DB migration, Host protocol/version, credential, 외부 Provider 호출, 사용자
Registry mutation을 수반하지 않는다. 집중 8 files / 84 tests, 전체 Vitest 249 files 중
247 passed / 2 skipped와 1,798 tests 중 1,794 passed / 4 skipped, typecheck, Agent Host build,
전체 ESLint, secret scan과 production build가 통과했다. CurrentUser 재활성화는 exact Host
`0.4.12-ac10g12`/protocol 9/schema 11, Web `ok`/storage `ready`로 수렴했고 실제 Settings UI는
1280×720에서 page/dialog overflow 0과 console warning/error 0을 확인했다.

## Scheduled Work specialist 역할 parity

| ID | 기준 | 현재 판정 |
|---|---|---|
| ACS-ROLE-01 | 예약 생성·명시적 재고정이 Research/Coder/Test/Architecture/Usage Monitoring/Deployment Readiness/Analyst 역할을 하나 이상의 canonical 집합으로 검증한다 | 코드 충족: UI와 strict Web Zod schema가 같은 순서와 중복·최대 개수 경계를 사용한다. |
| ACS-ROLE-02 | 선택 역할마다 평가·publish된 exact Agent/package/provider/model/runtime/reasoning/permission binding을 캡처하며 browser가 내부 ID를 주입할 수 없다 | 충족: 기존 server-owned composition capture와 immutable package preflight를 그대로 재사용한다. |
| ACS-ROLE-03 | Host durable graph와 Web projection이 Test/Architecture/Usage Monitoring/Deployment Readiness를 별도 specialist Task로 만들고 모든 specialist 뒤 Verifier→Main synthesis를 유지한다 | 코드 충족: composer 및 scheduled runtime 통합 테스트에서 5 specialist, verifier, synthesis의 7-task graph와 terminal 실행을 확인했다. |
| ACS-ROLE-04 | scheduled task/event/usage가 역할과 exact provenance를 보존하며 Usage Agent는 content-free Project snapshot만 받고 terminal replay가 Provider를 재호출하지 않는다 | 충족: 예약 원문 비주입, Store/usage validator와 replay 포함 집중 9 files / 91 tests 및 전체 1,794 passed / 4 skipped |
| ACS-ROLE-05 | 7-role editor가 production desktop/768px/360px에서 접근성과 overflow 회귀 없이 표시된다 | 충족: production Playwright 9/9에서 역할 선택·payload·CRUD/rebind/conflict와 접근성·overflow gate 통과 |

이번 parity slice는 schema/DB migration이나 Host protocol bump가 없고 기존 예약을 변경하지 않는다.
실제 사용자 Schedule, Registry mutation, 외부 Provider 호출도 수행하지 않았다. production은 exact
Host `0.4.12-ac10g12`/protocol 9/schema 11, Web `ok`/storage `ready`로 재활성화됐다.

## Deployment Readiness Agent 안전 기준선

| ID | 기준 | 현재 판정 |
|---|---|---|
| ACD-ROLE-01 | `deployer`가 planning/clarification/runtime/Provider/Registry/Settings에서 동일한 실행 역할로 검증된다 | 코드 충족: canonical role과 built-in/template/provider quality 동기화 |
| ACD-ROLE-02 | 서버 snapshot이 Project별 준비도 집계만 포함하고 식별자·경로·origin·계정·credential·content를 제외한다 | 코드 충족: bounded projection과 부정 assertion 추가 |
| ACD-ROLE-03 | 완료된 Run 중 성공 completion assessment와 passed verification이 있는 경우만 verified evidence로 인정한다 | 코드 충족: `verifiedCompletedRuns`와 fail-closed blocker 추가 |
| ACD-ROLE-04 | Deployer의 package tool/workspace grant를 실행 요청에서 제거하고 snapshot 실패 시 Provider 전에 차단한다 | 코드 충족: Interactive/Scheduled Runtime 및 fail-closed 오케스트레이터 테스트 |
| ACD-ROLE-05 | `deploy`/`merge`/`delete`는 review 가능하지만 Web/Host 실행 불가이고 exact R2 승인으로 승격되지 않는다 | 코드 충족: R3 prepare `executable=false`, execute `409`, Host 호출 0 회귀 |
| ACD-ROLE-06 | Scheduled Work에서 exact frozen binding, durable task/event/usage와 Verifier→Main replay 계약을 유지한다 | 코드 충족: 7-Agent scheduled terminal/replay 통합 통과 |
| ACD-ROLE-07 | Settings와 Schedule editor가 production desktop/tablet/mobile에서 접근성·overflow 없이 표시된다 | 충족: production Playwright desktop/768px/360px 9/9, 실제 service health와 enabled Deployer public Registry seed 확인 |
| ACD-ROLE-08 | 서버가 Deployer 자연어가 아닌 durable Run/Task/readiness 증거로 content-free, non-executable Deployment Proposal을 만든다 | 코드 충족: strict schema, unknown/executable claim 거절, public projection 부정 테스트 추가 |
| ACD-ROLE-09 | Review와 Forge modal이 proposal 증거·blocker·rollback/health/exact approval 필수 조건을 표시하고 blocked 상태에서 준비를 차단한다 | 충족: ready CTA/modal production E2E, blocked UI state와 서버 fail-closed 회귀, axe critical/serious 0 |
| ACD-ROLE-10 | Forge prepare/execute가 top-level completed가 아니라 서버 completion assessment의 completed/passed를 요구한다 | 코드 충족: status-only/failed verification을 Registry·Host 이전 409로 거절하고 exact R2/R3 회귀 유지 |
| ACD-ROLE-11 | rollback/pre-health/post-health 근거가 verified artifact metadata에서만 분류되고 경로·본문·hash가 Proposal에 노출되지 않는다 | 코드·E2E 충족: available/missing/user-action-required 상태와 bounded count, content-free projection 검증 |
| ACD-ROLE-12 | exact R2 실행 뒤 durable Host journal의 승인 payload hash와 외부 receipt hash를 Run별로 복구하며 private Forge 식별자는 공개하지 않는다 | 코드·E2E 충족: bounded read-only RPC/API, 새로고침 projection, repository/connection/correlation/credential 부정 assertion, desktop/768/360 3/3 |
| ACD-ROLE-13 | Host materialization 뒤 managed workspace의 exact content를 재읽어 byte/SHA-256을 검증한 결과만 content-free durable receipt로 만든다 | 코드 충족: transient content 제거, receipt/worktree commit·artifact exact match, drift 부정 테스트 |
| ACD-ROLE-14 | rollback과 pre/post health는 strict 구조 및 passed 상태를 통과해야 하며 이름만 일치하는 파일은 승인 증거가 아니다 | 코드 충족: strict JSON semantic validator, missing/unverified/verified 3-state와 fail-closed Proposal blocker |
| ACD-ROLE-15 | exact R2 prepare/execute가 payload뿐 아니라 aggregate evidence commitment를 반복 검증하며 승인 후 drift를 Host 이전에 거절한다 | 코드 충족: rollback/pre-health R2 gate, post-health 후속 표시, prepare projection, execute input binding, tampered receipt/commitment 409와 Host call 0 회귀 |
| ACD-ROLE-16 | Review가 R2 선행 증거와 post-deploy 후속 증거를 구분하고 사용자가 strict JSON 형식을 화면에서 확인할 수 있다 | UI/E2E 충족: 3-state check label, 접이식 파일/필드 안내, desktop/768/360 Review 회귀 |
| ACD-ROLE-17 | Agents 패널이 Ari 기본 Agent 구성과 사용자가 등록한 Agent를 같은 “등록” 수치로 오인시키지 않고 스크롤 목록에 키보드로 진입할 수 있다 | UI/E2E 충족: 요약을 `구성`으로 표시하고 카드별 `Ari 기본 제공`/`사용자 등록` 출처를 노출, focus-visible scroll region과 desktop/768/360 axe·overflow 3/3 통과 |
| ACD-ROLE-18 | exact R2 deployment health 결과는 immutable stdio bundle·Host invocation provenance와 결합되고 원본 result 대신 content-free attestation만 저장된다 | 충족: exact Tool/operation/command, read workspace, always approval, request/result/commit/runtime/catalog binding을 strict 검증한다. sanitizer가 없거나 drift/임의 text이면 artifact 저장 전 `invalid_output`이며 원본 buffer를 0으로 덮어쓴다. 실제 임시 DB canary에서 durable journal, exact approval, content-free artifact와 restart readback을 확인했다. |
| ACD-ROLE-19 | health runner는 모델이 정한 shell/endpoint/profile이 아니라 bundle 고정 check만 실행하고 commit·loopback 상태를 fail closed로 판정한다 | 충족: `/W4 /WX` 1.0.1 bundle이 `git-head-match`, Web 3100, Host 3210만 실행한다. Program Files manifest/catalog/ACL, actual Broker launch, root/descendant orphan 0, 현재 commit passed와 commit/profile drift 차단을 확인했다. |
| ACD-ROLE-20 | Agent Studio가 Tool risk를 보존하고 R2 신규 runtime을 매 invocation 승인으로 구성할 수 있다 | 코드·production bundle E2E 충족: 등록 Tool 편집, R0~R3 선택, R2 `always` 기본값과 exact operation/read workspace payload를 desktop mutation fixture로 검증했다. responsive/axe desktop/768/360 포함 5 passed/4 intentional skipped. |
| ACD-ROLE-21 | 브라우저는 path/commit/provenance를 정하지 못하고 완료·검증된 Run과 rollback evidence에서 서버가 exact health invocation을 구성하며 version/hash drift를 승인 전에 차단한다 | 충족: 전용 prepare/execute strict route, same-origin, 현재 commit 재확인, Run/Task/evidence/provenance/input byte/hash 재검증과 stale version 409. route/unit 집중 5 tests 통과. |
| ACD-ROLE-22 | Review가 pre/post health를 별도 exact R2 흐름으로 표시하고 완료 attestation의 commit/bundle/commitment만 새로고침 가능한 이력으로 공개한다 | 충족: private path/raw result/package/policy hash 비투영, artifact SHA/byte 재검증, invalid attestation 격리. desktop/768/360 production E2E 3/3 및 실제 열린 페이지 console warning/error 0. |

세부 계약은 `docs/agent-cloud/deployment-readiness-agent-spec.md`를 따른다. 실제 외부 배포,
Provider/Forge 호출, credential 변경과 사용자 Registry/Schedule mutation은 이 기준선 검증에 포함하지 않는다.
구조화된 검토와 승인 경계는
`docs/agent-cloud/deployment-proposal-approval-spec.md`를 따른다.
Trusted runner의 신뢰·설치·미완료 경계는
`docs/agent-cloud/trusted-deployment-health-runner-spec.md`를 따른다.

최신 최종 gate는 전체 Vitest 254 passed/2 skipped files 및
1,829 passed/4 skipped tests, typecheck, Host build, full lint, secret scan, Next production build,
Host restart canary와 Deployment Proposal/Forge history production Playwright 3/3이 통과했다.
기존 Settings/Schedule production Playwright 9/9 기준선도 보존한다. 정상 CurrentUser stop→start는 listener/writer/secret projection 0에서
Host `0.4.12-ac10g12`/protocol 9/schema 11, Web `ok`/storage `ready`로 복구됐다.
후속 Web IDE production Playwright는 Agents 구성 출처를 포함해 18 passed/6 intentional skipped,
실패 0으로 통과했다.
Web IDE·Schedule·notification 최종 결합 회귀는 30 passed/6 intentional skipped, 실패 0으로
다시 통과했다.
Trusted Deployment Health Review 집중 production Playwright는 desktop/768px/360px 3/3으로
통과했다. 최신 production 재배포 뒤 설치 Broker의 고정 check 3개, root/descendant orphan 0과
격리 임시 DB exact R2·content-free artifact·restart journal readback canary도 다시 통과했다.

## Definition of Done

단계 완료 보고에는 다음을 반드시 포함한다.

- 충족/미충족 acceptance ID
- 실행한 test command와 결과
- failure-injection 결과
- schema/migration/version 변화
- 보안/secret scan 결과
- 실제 활성 Agent/runtime/model과 fallback
- usage 측정 출처와 unavailable 항목
- 알려진 제한과 rollback 방법
- 다음 단계 시작 가능 여부
