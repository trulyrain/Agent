# AC-04 / AC-05 구현 보고서

상태: **실제 mixed-provider Work의 GitHub Draft PR #2와 GitLab branch push·Draft MR #1 replay 완료, full GitLab first Run은 보류**

기준일: 2026-07-29 (GitLab HTTPS 선행조건 재검증: 2026-08-04)

## 판정

AC-04와 AC-05의 Host-owned 구현, offline migration, mock Forge
conformance, local Git integration, durable orchestration E2E와 실제 Ari Web
Work→Agent Host RPC 통합은 통과했다.
2026-07-27에는 사용자가 지정한 GitHub 테스트 저장소에서 exact R2 승인을
받아 실제 Draft PR #1을 생성했다. 2026-07-29에는 실제 mixed-provider
Work Run의 Host commit을 별도 exact R2 승인으로 GitHub에 push하고, 다시
분리된 exact R2 승인으로 Draft PR #2를 생성했다. 다음 외부 조건은 아직
완료하지 않았다.

- 실제 GitLab/GitHub credential의 expiry/revoke canary
- GitLab draft MR을 포함하는 원래 AC05-06 full first Run. 2026-08-04에는
  self-managed GitLab의 HTTPS sign-in, 공개 project API/Git read, 사용자 token의
  DPAPI 등록과 authenticated probe를 확인했다. 별도 exact R2 승인으로
  `ari/gitlab-forge-canary-20260804` branch를 push하고
  [Draft MR #1](https://gitlab.all4land.com:15780/jinu/jinu-test/-/merge_requests/1)을
  생성했으며 두 action의 동일 idempotency replay가 같은 action/version과 외부
  객체로 수렴했다. 다만 Research→Coder→Verifier→Main 전체 Run과 결합한
  GitLab first Run은 아직 미검증이다.
- GitLab API가 반환하는 `web_url`은 legacy HTTP public origin을 가리켰다.
  Ari는 이 값을 사용하지 않고 등록된 exact HTTPS origin으로 MR 링크를
  구성하며 해당 canonical HTTPS MR URL의 200 응답을 확인했다. GitLab 서버의
  `external_url` 정리는 별도 운영 항목이다.
- 실제 GitHub mutation 직후 Host를 강제 종료하는 외부 failure injection.
  동일 경계의 synthetic remote crash/restart와 실제 GitHub idempotent replay는
  각각 통과했지만 둘을 한 외부 canary에서 결합하지 않았다.

따라서 현재 개인 배포의 GitHub parity 기준으로 AC04-06의 실제 approved
write와 AC05-06의 Research→Coder→Verifier→Main→push→Draft PR 연결은
확보했다. AC04-09는 실제 Host process와 격리 remote failure injection으로
통과했고 실제 GitHub replay도 중복 0을 확인했지만, 위 미결 외부 조건 때문에
AC-04/AC-05 전체 production acceptance를 완료로 표시하지 않는다.

## 구현된 경계

### schema와 migration

- Agent Host schema v8
- `forge_write_actions`, `forge_webhook_deliveries`
- Run/Plan/Task/dependency/Attempt/route/gate/usage ledger
- immutable binding, monotonic transition, append-only usage/Attempt/Forge
- v7→v8 offline backup, failure restore, unchanged-image rollback
- post-migration write 뒤 rollback 거부
- `upgrade:agent-host:v8`, `rollback:agent-host:v8`
- 기존 사용자 DB 자동 migration 금지

### Local Git / artifact

- 검증된 absolute Git executable과 SHA-256
- shell 없는 argv 실행, credential prompt 차단
- repository private staging과 public path 비노출
- Host 생성 branch/worktree path
- attempt별 worktree, base SHA, stale-base stop/replan
- dirty/unowned/nested/main worktree 삭제 거부
- content-addressed artifact와 project/run/task/attempt provenance

### Forge

- Ari JSON schema v4의 versioned `ForgeConnection` Registry와 v3→v4 migration
- Settings의 Git 저장소 탭에서 GitHub.com/GHES와
  GitLab.com/self-managed 연결 생성·편집·비활성화·삭제
- 타입별 고정 HTTPS origin 검증, 서버 측 인증 probe와 인증 계정 ID 확인
- Access Token은 Windows DPAPI secret store에만 저장하고 Registry와
  browser projection에는 `secretConfigured`만 노출
- 연결 확인용 credential은 15분 setup session으로 암호화 staging하고,
  commit 전 재검증·revision 충돌 검사를 수행
- provider-neutral read/write 계약
- GitLab.com/self-managed read mapping
- GitHub.com/GHES read parity
- repo/branch/issue/change request/approval/pipeline/job
- Host-only credential resolver, fixed HTTPS origin, redirect 거부
- push는 Agent credential이 아닌 trusted Host broker만 사용하며 credential은
  고정 HTTPS origin을 호출하는 단기 Git child environment에만 존재
- browser는 workspace ID/revision과 repository-relative path만 보내며,
  Gateway가 canonical path를 one-shot private stage로 Host에 전달
- fixed `--force-with-lease` CAS로 새 branch는 원격 부재를, 기존 branch
  갱신은 exact expected remote SHA를 강제
- draft change request/comment/pipeline trigger/retry
- exact payload hash + approval + risk + idempotency + correlation
- merge/deploy/delete는 AC-04C에서 승인 여부와 무관하게 비활성
- crash-after-remote 결과를 polling reconciliation으로 복원
- HMAC/timestamp/delivery replay 검증
- 같은 webhook delivery 10회 수신 시 durable transition 1회
- 모든 write action을 exact project/run에 귀속
- Run budget 100%에서 remote action 0건
- Agent Host opt-in Forge runtime과 authenticated loopback
  `forge.action.execute/get` RPC
- Host가 exact `ForgeConnection` revision을 다시 확인하고 Windows DPAPI
  credential을 직접 해제하므로 Web RPC와 browser payload에는 credential
  원문 또는 secret reference가 포함되지 않음
- 완료된 Work 카드의 `Draft PR/MR 준비`에서 repository/source/target/title을
  입력하고, 서버가 산출한 exact R2 payload와 SHA-256을 검토한 뒤에만
  실행 가능
- Web `prepare`는 외부 쓰기 0건이며 `execute`는 같은 action과 hash,
  connection revision, `approve-exact-r2` 확인을 재검증
- merge/deploy/delete는 계속 비활성. credential-isolated Git push는
  `ARI_FORGE_GIT_PUSH_LAUNCH=1` 명시 opt-in에서만 활성
- Forge UI는 기존 원격 branch 또는 서버 workspace commit push를 선택하고,
  push와 Draft PR/MR을 서로 다른 exact R2 payload로 각각 승인

### durable orchestration

- Main decision `direct | delegate | clarify | approval`
- Chat delegation 거부
- DAG dependency, missing/self/cycle 거부
- manual exact/auto deterministic routing
- capability/privacy/local-only/health/circuit/quota/concurrency/reasoning/budget
  hard constraint
- Attempt/Dispatch/scheduler epoch fence
- stale completion 무시
- retry/fallback 시 이전 failure/evidence 보존
- completion authority
- decision gate가 열린 동안 dispatch 0건
- exact budget reservation/settlement
- telemetry가 없으면 token을 만들지 않고 `unavailable`
- cancel 시 reservation 반환과 unavailable usage 정산
- Host 재시작 시 active Run/Task/Attempt를 `interrupted`, 자동 재실행 0
- thread별 snapshot/history 격리
- `parentRunId + revisionNumber` lineage
- Web의 계획 수정은 원본 Run을 덮어쓰지 않고 새 revision Run 생성

### Ari Web Work 실제 연결

- Next.js의 Work 생성은 JSON UI projection 생성 뒤 Host `run.create`를 먼저
  등록하고, 실패 시 모델 호출을 시작하지 않는다.
- LLM plan은 Host의 검증된 DAG로 변환하며 사용자 승인 전 Task dispatch는
  0건이다.
- specialist, verifier, Main synthesizer는 모두 호출 전에 exact
  AgentDefinition/Provider-or-Runtime owner/ModelProfile revision과 reasoning,
  capability, privacy, budget을 Host Attempt로 예약한다.
- 모델 응답 뒤 provider/runtime/estimated/unavailable source를 usage ledger에
  정산하고 evidence hash로 Attempt를 완료한다. prompt와 응답 원문은 Host
  orchestration DB에 저장하지 않는다.
- 실패, plan 거절, 실행 취소는 Host terminal state와 미정산 reservation을
  먼저 수렴시킨다. UI용 JSON 상태는 같은 lifecycle의 compatibility
  projection으로 유지한다.
- Main Agent와 각 하위 Agent의 Registry provenance는 승인 대기 중 Web
  process가 재시작되어도 다시 확인할 수 있도록 비밀 없는 revision
  snapshot으로 고정한다.
- 새 revision Work는 원본을 수정하지 않고 Host의
  `parentRunId + revisionNumber` lineage로 생성한다.
- 실제 HTTP RPC를 사용하는 통합 시험에서 specialist 2명, verifier, Main
  synthesizer Work를 3회 연속 완료했고, Host DB close/reopen 뒤 대화별
  history와 revision lineage가 유지됐다.
- `/api/runs/{runId}/orchestration`은 Web JSON Run의 project/thread/run
  ownership과 Host snapshot을 대조한 뒤 no-store allowlist projection만
  반환한다. prompt/policy/evidence hash, workspace path, dispatch/lease/Host
  fence는 브라우저에 반환하지 않는다.
- 우측 실행 패널의 `Host 실행 원장`에서 specialist/verifier/synthesizer
  Attempt별 Agent/Provider-or-Runtime/Model revision, reasoning, state,
  elapsed와 usage source를 확인할 수 있다. 대화가 바뀌면 새 Run ownership이
  검증되기 전 이전 원장을 표시하지 않는다.

## 자동 첫 Run

자동 acceptance는 다음 순서로 실행한다.

1. 등록된 Research Agent와 Codex Coding Agent를 서로 독립적으로 예약
2. 두 Task의 exact Agent/Provider/Model revision 기록
3. verifier Task를 dependency 완료 뒤 한 번만 실행
4. provider/runtime usage source와 비용 정산
5. final evidence hash로 Run 완료
6. exact R2 승인 뒤 GitLab draft change request adapter 1회 실행
7. 동일 요청 replay에서 remote call 추가 0건

Forge 단계는 실제 adapter 계약을 사용하는 격리 remote mock이며, Web Work
단계는 실제 Agent Host HTTP RPC와 SQLite DB를 사용한다. 모델 응답과 remote
credential은 test double이므로 외부 비용과 상태 변경은 없다.

## 실제 GitHub external canary

2026-07-27 사용자의 exact R2 승인으로 다음 실제 원격 canary를 수행했다.

- repository: `trulyrain/Agent`
- base/head: `main` ← `ari/ac05-forge-canary-20260725`
- source commit: `6bbebe8e2a71876eceee8f08b20fcaa541f905ab`
- payload hash:
  `062a1d19eea562b462ba94bfd986fc2487e9f4d875f81b68dbcf0fddbed68941`
- Ari Run: `602ce82f-bc67-4b33-80d5-42b0aa2121bc`
- Ari action: `forge-ac05-canary-20260727`
- remote result: GitHub Draft PR
  [trulyrain/Agent#1](https://github.com/trulyrain/Agent/pull/1)
- remote diff: 문서 1개, 13줄 추가, commit 1개
- prohibited side effect: merge/deploy/delete/protected-branch write 0건

최초 execute의 Web 응답은 HTTP 503으로 유실됐지만, Host 저널은 payload hash와
외부 객체 `1`을 가진 `applied` version 3 상태였다. GitHub에는 같은 correlation
marker를 가진 Draft PR 하나만 존재했다. 동일 action id와 idempotency key로
exact payload를 재호출했을 때 HTTP 200으로 같은 외부 객체 `1`이 반환됐고
추가 PR은 생성되지 않았다. 이는 실제 원격 쓰기 뒤 응답 유실에 대한
idempotency 증거지만, Host 프로세스를 강제로 종료한 AC04-09 failure injection
자체를 대체하지는 않는다.

credential 원문은 source, PR body, browser-safe receipt와 이 보고서에 기록하지
않았다. 사용량은 Demo provider가 실제 token telemetry를 제공하지 않아
`측정 불가`이며 추정하지 않는다.

## Credential-isolated push와 Host crash evidence

2026-07-27 credential-isolated Git push 경계를 Web에서 Agent Host까지
연결했다. workspace binding identity와 relative path는 Gateway가 다시
검증하고 canonical repository는 1회용 private stage로만 전달한다. Agent
process, browser response, 일반 Forge execute RPC, DB와 audit projection에는
credential 또는 absolute repository path가 없다. 같은 synthetic boundary에서 credential을
회수한 뒤 새 action/stage를 제출하면 remote push 전에 차단되고 remote create call은 1회로
유지되는 것도 확인했다. 이것은 실제 GitHub/GitLab credential 폐기를 대신하지 않는다.

격리 synthetic remote를 사용한 process failure injection은 실제 Agent Host가
push를 마친 직후 DB `applied` 반영 전에 exit code 86으로 종료되도록 했다.
같은 schema v8 DB로 Host를 재시작하고 동일 action/idempotency를 replay한
측정 결과는 다음과 같다.

- Host crash: 1회
- remote push: 1회
- duplicate remote push: 0회
- recovered state: `applied`
- exact replay: stable
- credential in RPC: false
- repository path in RPC: false

이 결과는 AC04-09의 process/restart failure injection 증거다. 테스트 remote와
credential은 synthetic이므로 실제 GitHub/GitLab credential·원격 branch canary를
대체하지 않으며 `productionReady`는 false다.

실제 disaster canary 전에 현재 npm에서는 `npm run preflight:forge:disaster-canary -- --` 뒤에 forge kind,
HTTPS base URL, `owner/repository`, source SHA, `main`, 전용 `ari/canary/*` branch를 정확히
전달한다. 이 preflight는 network/credential read/write 0이며 draft review, synthetic
crash/revoke 기준선과 사용자 직접 credential revoke→replace 복구계획이 모두 있을 때만
path/credential을 포함하지 않는 deterministic `planHash`를 발급한다. 7-case 부정 테스트에서
HTTP origin, URL credential, main branch, ready review와 revoke 기준선 누락을 모두 차단했다.

2026-08-09 plan hash `11b368...3057`로 실제 GitHub canary를 수행했다. 격리된 임시 Host DB와
clone, 메모리→child IPC credential을 사용해 `trulyrain/Agent`의 전용
`ari/canary/host-crash-revoke-20260809` branch에 exact source
`2770e78d4f322e3fedd92998b7dc19d49c97da2e`를 push한 직후 Host를 exit 86으로 종료했다.
재시작 Host는 remote를 reconcile해 `applied`로 수렴했고 동일 execute replay의 remote push는
0건이었다. Ari resolver에서 credential을 제거한 상태의 별도 `-revoked` branch write는 차단되어
원격 ref가 생기지 않았고, 복원 뒤 [Draft PR #3](https://github.com/trulyrain/Agent/pull/3)을 만들었다.
primary GitHub OAuth token 자체를 provider에서 폐기하지는 않았다. 그 단계는 운영 인증을 끊지 않는
disposable canary token이 별도로 제공될 때만 수행한다.

## AC05-06 실제 first Run preflight

실제 provider 비용과 원격 side effect 전에 Registry 역할 배정을 fail-closed로
검사하는 읽기 전용 preflight를 제공한다.

```powershell
npm run preflight:ac05:first-run
npm run preflight:ac05:first-run:gitlab
```

기본 명령은 현재 운영 대상인 GitHub parity를 요구한다. 두 번째 명령은
GitLab이 HTTPS로 전환된 뒤 원래 acceptance 계약을 재개할 때 사용한다.
HTTP GitLab을 허용하기 위해 fixed-origin TLS 정책을 낮추지 않는다.
preflight는 Provider/Runtime probe나 모델 호출,
credential 해제, remote read/write를 수행하지 않고 Registry의 공개 가능한
revision/binding만 출력한다.

Settings의 `공급자 및 Agent` 첫 화면도 같은 fail-closed 핵심 조건을
`실제 Agent 업무 준비` 3개 항목으로 표시한다. Coder 항목은 exact Codex
Runtime/model과 `git-worktree` 권한을, Project workspace 항목은 같은
Project의 system-managed write workspace와 read-only source를, Forge
항목은 ready GitHub 또는 HTTPS GitLab 상태와 저장된 credential을 요구한다.
각 항목은 Coder 편집기, Project 설정, Forge 연결 편집기로 이동하며 저장하지 않은 Registry draft가
있을 때는 이동을 차단한다. Settings API는 root path 없이 binding ID,
Project ID, kind/access/status/revision 같은 공개 메타데이터만 반환한다.
360px에서는 세 항목을 내부 가로 탐색으로 제공해 workspace 목록 영역과
페이지 폭을 침범하지 않는다.

2026-07-27 최초 실제 Registry 결과는 다음 blocker를 확인했다.

- Research Agent가 외부 API/local-compatible Provider가 아니라
  Antigravity runtime 모델에 고정됨
- Coder Agent가 Codex runtime이 아니라 외부 OpenAI-compatible Provider
  모델에 고정됨
- GitHub ForgeConnection은 ready지만 GitLab ForgeConnection은 등록되지 않음
- 선택된 모델들의 usage source가 `unavailable`이므로 token/cost는 추정하지
  않고 측정 불가로 기록됨

이후 Settings API를 통해 기존 revision을 보존하면서 Research Agent를
All4land `b200/minimax-m3`, Coder Agent를 Codex `gpt-5.6-terra`에 배정한
새 revision을 활성화했다. GitHub parity preflight는 blocker 0으로 통과했고,
GitLab preflight는 ForgeConnection 부재 때문에 계속 fail-closed다.

Coder worktree 경계를 추가한 뒤 2026-07-27에 실행한 GitLab preflight에서는
Main/Research/Verifier와 Coder의 Codex model binding은 확인됐지만 다음 세
항목이 차단됐다.

- Coder revision의 workspace 권한이 아직 `git-worktree`가 아님
- 같은 Project에 system-managed workspace와 read-only source binding이
  함께 없음
- ready GitLab ForgeConnection과 저장된 credential이 없음

모든 선택 모델의 현재 Registry usage source도 `unavailable`이므로 이
preflight에서는 token과 cost를 측정하거나 추정하지 않는다.

2026-07-28에는 사용자의 결정에 따라 당시 HTTP-only GitLab을 acceptance에서
제외하고 GitHub HTTPS parity를 기본 운영 target으로 전환했다. 2026-08-04
GitLab HTTPS origin과 공개 read 경로가 다시 열렸고, 같은 날 access token의
DPAPI 등록, authenticated probe, 실제 branch push·Draft MR과 replay도
통과했다. full multi-Agent GitLab first Run 전까지 GitHub parity 판정은
기본 운영 기준으로 유지한다. Project
`4e4c18ca-c4c2-4f36-b544-94fa22c8c0da`의 managed/source binding과 기존
ready GitHub connection을 확인했고, Coder는 기존 v2를 보존한 v3에서
Codex `gpt-5.6-terra`와 `git-worktree` 권한으로 활성화했다. 이후
`npm run preflight:ac05:first-run`은 blocker 0, `ready: true`로 통과했다.
이 preflight와 Agent revision 변경은 외부 Provider 호출과 GitHub remote
write를 수행하지 않았다.

이 설정 변경 과정에서 Agent partial PATCH가 생성용 default 배열을 주입해
기존 manual model selector를 빈 배열로 해석하는 결함도 발견했다.
create/patch schema를 분리하고 workspace 권한만 보낸 PATCH가 다른 필드를
보존하는 회귀 테스트를 추가했다.

## 실제 Registry 기반 Work first Run

2026-07-27 실제 사용자 Registry와 schema v8 Agent Host를 사용해 다음
revision lineage를 실행했다.

- project: `91d11bd2-2d39-4cfb-b547-b8bf53df6ead`
- thread: `94eeffb1-a7f0-46f5-9715-314ebfa2b17e`
- terminal Run: `234071a4-cd60-46e0-9366-c895def61f05`
- parent Run: `c970e042-937c-404a-bf35-0c2de5294263`
- revision: 9
- result: `completed`

Research와 Coder는 dependency 없는 두 Task로 동시에 `running`이 됐고,
둘이 완료된 뒤에만 Verifier, 그 다음 Main synthesizer가 실행됐다. 품질
검증 실패는 원본 Run을 수정하지 않고 새 revision으로 보정했으며, terminal
Run에서 수정 revision을 생성할 수 있도록 Web runtime 계약과 10개 상태
회귀 테스트를 추가했다.

Host의 browser-safe orchestration projection에서 확인한 실제 provenance와
측정 usage는 다음과 같다.

| 역할 | Agent revision | Provider/Runtime | Model | reasoning | 측정 token |
|---|---|---|---|---|---:|
| Research | `agent:user:f5d1966b-c5e1-48e0-a046-fe7fefefd259:v2` | All4land Provider | `b200/minimax-m3` | auto | 6,003 |
| Coder | `agent:user:1c9b73d3-1a44-413c-977c-d74ad2114ea7:v2` | Codex Runtime | `gpt-5.6-terra` | medium | 16,728 |
| Verifier | `agent:user:ac8fd0ec-b57e-4719-bd1e-baf21b5dc5b6:v1` | Codex Runtime | `gpt-5.6-luna` | low | 18,755 |
| Main synthesizer | `agent:user:e8524c45-71b6-4224-9aa2-4572929d2657:v1` | Codex Runtime | `gpt-5.6-sol` | medium | 22,517 |
| 합계 |  |  |  |  | 64,003 |

token은 provider/runtime이 보고한 값만 기록했다. 네 Attempt 모두
`settled`지만 cost telemetry는 제공되지 않아 비용은 측정 불가이며 0으로
추정하지 않는다. 계획 생성에 사용된 별도 planner 호출은 이 Host Attempt
합계에 포함하지 않는다.

## Coder worktree 산출물 경계 보강

Coder는 이제 Agent revision에 명시된 `workspaceAccess: git-worktree`와 같은
Project의 ready managed workspace + read-only linked source가 모두 있어야
Host Runtime으로 선택된다. LLM process의 `effectiveSandbox`는 read-only로
유지하고, strict JSON의 UTF-8 텍스트 파일 제안만 Host가 검증해 exact
Attempt branch에 commit한다. 파일 내용은 browser receipt에 포함하지 않고
artifact ID, 상대경로, SHA-256, byte count, media type과 commit provenance만
Run Task에 저장한다.

격리 통합 테스트는 실제 임시 Git repository와 `TrustedGitExecutor`,
authenticated `AgentHostServer`/RPC, `LocalWorkspaceBackend`를 연결했다.
가짜 Coder 응답을 투입한 뒤 Host commit, clean status,
`Ari-Attempt: <attemptId>` trailer, content-addressed artifact와 Files
미리보기를 확인했다. malformed JSON은 materialize 0건으로 차단되고,
Verifier prompt에는 exact
`worktrees/attempts/<attemptId>/<artifact.path>`만 전달된다. 외부 model
call과 remote write는 모두 0건이다. 실제 revision 9 Work Run은 이 보강 전
실행이므로 새 경계의 실제 Codex canary 근거로 사용하지 않는다.

## 실제 Codex Coder artifact evidence canary

2026-07-28에는 실제 사용자 data와 기본 Agent Host DB를 건드리지 않는
격리 Ari data/SQLite DB에서 Codex CLI catalog를 다시 조회하고 Sol, Terra,
Luna를 등록했다. `AriRuntimeBroker`에는 Ari 관리 workspace와 하위 worktree에
상속되는 read/execute 권한만 추가했다. 원본 Git checkout에는 쓰지 않고
Host-owned Attempt worktree에만 산출물을 materialize했다.

- thread: `8be3a008-15bc-4316-a0ae-003dadab3f19`
- Run: `2db162d3-fc1a-4627-af13-473635171c0c`
- result: `completed`
- independent verification: `passed`
- Coder RuntimeSession:
  `work:2373392b-3805-451f-9b33-c6018b3631c0`
- Verifier RuntimeSession:
  `work:789517fb-9f23-4b68-aa2e-e009268999d8`
- attempt:
  `attempt-b01b1cfdef0b18f82548d46de4a65708a9bc3dc7c5eb0d18`
- base: `6bbebe8e2a71876eceee8f08b20fcaa541f905ab`
- Host commit: `47a414cc0654a216a56ed1ef1c6a1a1a8ae6ee31`
- sole artifact: `docs/ari-ac05-runtime-evidence-canary.md`
- byte count: `83`
- SHA-256:
  `7164a7fe201d4bdff7ba20c601665feb488fbe795237e0e1e306eab68b7bba1e`

Coder가 반환한 artifact metadata는 관리 workspace backend로 다시 읽었다.
상대경로 canonical/symlink 경계, 최대 artifact/byte 제한, UTF-8,
SHA-256과 byte count가 모두 일치할 때만 파일 내용을 메모리의 downstream
Agent 입력에 포함한다. 내용은 untrusted data로 표시하며 Run metadata,
browser projection, Host orchestration DB에는 저장하지 않는다. mismatch,
binary, 크기 초과, 경로 오류 또는 read 실패 시 내용 없이 `unavailable`로
fail closed한다.

명시적 Luna Verifier는 Terra Coder의 정확한 artifact path, 내용, hash,
byte count, commit과 sole-artifact 선언을 확인했고, 독립 최종 Luna
Verifier도 같은 evidence를 검사해 `passed`로 판정했다. 원본 checkout은
Run 전후 모두 HEAD
`6bbebe8e2a71876eceee8f08b20fcaa541f905ab`, clean 상태였고 remote URL과
push/PR 상태는 변경하지 않았다.

실제 CLI가 보고한 사용량은 다음과 같다. cost telemetry는 제공되지 않아
비용은 측정 불가이며 0으로 추정하지 않는다.

| 역할 | Model | 호출 | input | output | 합계 |
|---|---|---:|---:|---:|---:|
| planner + Main synthesizer | `gpt-5.6-sol` | 2 | 34,413 | 463 | 34,876 |
| Coder | `gpt-5.6-terra` | 1 | 11,148 | 196 | 11,344 |
| task verifier + independent verifier | `gpt-5.6-luna` | 2 | 239,525 | 4,471 | 243,996 |
| 합계 |  | 5 | 285,086 | 5,130 | 290,216 |

## 재부팅 복구 후 mixed-provider artifact canary

2026-07-29에는 실제 사용자 Registry와 기본 schema v8 Host DB를 사용하던
AC-05 추가 canary 도중 PC가 재부팅됐다. 재기동 전 SQLite online backup을
생성하고 stale online-writer marker를 복구한 뒤, 새 Windows Runtime Broker
recovery barrier보다 오래된 `starting` RuntimeSession을 자동 재실행하지
않고 `interrupted / host_restart`로 정규화했다. 복구 직후 active
RuntimeSession, non-empty controller와 orphan process는 모두 0건이었다.

복구 과정과 첫 재실행에서는 다음 fail-closed 결함을 발견하고 회귀 계약을
추가했다.

- Windows named-pipe RPC가 이미 settlement된 뒤 늦게 보낸 `error`가 Web
  Host 전체를 종료하지 않도록 stream lifetime의 inert error listener를
  유지한다.
- terminal/superseded plan revision은 승인할 수 없고, 오직 현재
  `awaiting_approval` revision만 실행한다.
- 모델이 최종 답변 대신 `<function_calls>`, `<tool_calls>` 또는 `<invoke>`
  transcript를 반환하면 specialist 성공으로 정산하지 않는다.
- model Runtime의 pre-materialization 메모와 Host의 post-materialization
  receipt를 분리한다. artifact는 자기 자신의 최종 commit/hash를 본문에
  넣을 수 없으며, 별도 `worktreeResult`와 `verified worktreeEvidence`가
  path/byte/SHA-256/commit provenance의 권위 있는 근거다.
- 품질 게이트는 bounded 산출물의 정직한 완료와 전체 production acceptance를
  구분한다. 올바르게 공개한 미검증 외부 조건만으로 bounded Work를 실패로
  바꾸지 않는다.

새 계약을 완전히 로드하도록 Agent Cloud를 정상 drain/restart한 뒤 다음
terminal revision이 실제 mixed-provider 경로에서 완료됐다.

- thread lineage root:
  `4748aa56-626a-451e-ad32-5252525dedaa`
- completed Run:
  `c478a3d6-45bb-4025-b2d7-72fcb126384c`
- Research:
  All4land `b200/minimax-m3`
- Coder:
  Codex `gpt-5.6-terra`, RuntimeSession
  `work:d0e0be8e-de5b-40ca-ade0-4b92398a43a7`
- Verifier:
  Codex `gpt-5.6-luna`, RuntimeSession
  `work:b43906e5-3c73-473a-9c2f-b6a311f4988f`
- attempt:
  `attempt-47fb31edee21d6f4aac1d0e8e489dc0cbc0a305e6a4108b1`
- base:
  `6bbebe8e2a71876eceee8f08b20fcaa541f905ab`
- Host commit:
  `2770e78d4f322e3fedd92998b7dc19d49c97da2e`
- sole artifact:
  `docs/ari-ac05-operational-acceptance-20260729.md`
- byte count:
  `4,099`
- SHA-256:
  `58baa4475b1a2def42d6092fc152255b92681f1010ff090439241937d089b98f`

worktree 파일, content-addressed Host artifact와 Git commit blob을 각각 다시
읽어 byte count와 SHA-256이 모두 일치함을 확인했다. source checkout은
clean 상태였고 이 Run의 Forge event, push, PR과 배포는 0건이다.

Host가 실제 정산한 usage는 다음과 같다.

| 역할 | Model | input | output | 합계 |
|---|---|---:|---:|---:|
| Research | `b200/minimax-m3` | 1,390 | 4,172 | 5,562 |
| Coder | `gpt-5.6-terra` | 15,395 | 1,376 | 16,771 |
| task verifier | `gpt-5.6-luna` | 12,694 | 724 | 13,418 |
| independent verifier | `gpt-5.6-luna` | 49,935 | 838 | 50,773 |
| Main synthesizer | `gpt-5.6-sol` | 19,322 | 347 | 19,669 |
| 합계 |  | 98,736 | 7,457 | 106,193 |

각 attempt의 token source는 provider 또는 runtime으로 정산됐다. cost
telemetry는 제공되지 않아 비용은 측정 불가이며, 저장된 0을 실제 비용
0으로 해석하지 않는다. 이 시점의 local canary는 재부팅 복구, mixed
provider, Host-owned artifact와 품질 판정 경계를 입증했고 아래의 별도
승인된 Forge action이 동일 Run에 외부 branch와 Draft PR을 연결했다.

## 같은 Run의 실제 GitHub push와 Draft PR

2026-07-29 완료 Run
`c478a3d6-45bb-4025-b2d7-72fcb126384c`의 exact Host commit을 기존 ready
GitHub connection revision 1과 같은 Run ID에 결합했다. Agent나 브라우저에
credential 또는 canonical repository path를 전달하지 않고, 관리 workspace
안의 exact Attempt worktree를 private stage로 Host에 전달했다.

- repository: `trulyrain/Agent`
- source commit:
  `2770e78d4f322e3fedd92998b7dc19d49c97da2e`
- source branch:
  `ari/301b07da-aac2-4f14-b4c4-81baa073b8a7/c478a3d6-45bb-4025-b2d7-72fcb126384c/1c3b34d1-8acc-4fab-b35f-699d2c8f277e/attempt-47fb31edee21d6f4aac1d0e8e489dc0cbc0a305e`
- push exact R2 payload hash:
  `f92111852603a3b7b6b20168a7a6c25de74c30d248b7c9aafa7615cd7ab1601e`
- push Host result: `applied`, version 3
- Draft PR exact R2 payload hash:
  `60e6bf679b52f6c3a9ef60cd5268e05323bb033a9740a3df38e146b8ddb6e32a`
- Draft PR Host result: `applied`, version 3, external object `2`
- GitHub state:
  [Draft PR #2](https://github.com/trulyrain/Agent/pull/2),
  `OPEN / Draft`, base `main`

독립 `ls-remote`와 GitHub PR 조회에서 branch와 PR head가 모두 exact source
commit과 일치했다. Push와 Draft PR 각각 동일 action/idempotency를 다시
전달했을 때 Host는 같은 version 3 기록과 같은 외부 객체를 반환했다.
같은 head branch의 PR 조회 결과도 #2 한 건뿐이어서 duplicate branch
update와 duplicate PR은 0건이다. 이는 현재 GitHub parity의 실제
AC04-06/AC05-06 원격 evidence다. GitLab HTTPS 전환과 실제 외부 mutation
타이밍의 Host-crash 결합 canary는 별도 미검증으로 유지한다.

## 자동 evidence

### 2026-08-09 실제 Research→Verifier→Main 회귀

실제 Registry에 등록된 Antigravity Research Agent와 Codex 품질·Main Agent를
사용한 Web Work Run `98e9eba9-3151-46f9-8873-033863d1910b`이
`completed / passed`로 수렴했다.

- Research: Antigravity `gemini-3.6-flash-high`
- independent Verifier: Codex `gpt-5.6-luna`
- Main synthesis: Codex `gpt-5.6-sol`
- Antigravity stream에서 완료된 `search_web`와 `read_url_content`만 web evidence로
  인정하고, 모델 본문에 실제 http(s) 출처가 없으면 evidence를 만들지 않는다.
- planner prompt와 서버 검증이 전체 Run의 최종 종합을 별도 specialist Task로
  중복 생성하지 않도록 했으며, 독립 품질 점검과 Main 최종 답변은 기존
  오케스트레이터 단계가 소유한다.
- Host 원장의 terminal 상태를 기준으로 polling을 종료하고 중첩 bootstrap/
  orchestration 요청을 직렬화했다. Agent 표시도 이름과 역할을 분리한다.

같은 코드에서 `npm run check`의 1,718 tests와 Web IDE/모델 선택 집중 E2E
31건, 역할 provenance desktop E2E 7건이 통과했다. 이 회귀는 외부 Forge
mutation이나 AC-10 예약 Provider 실행을 포함하지 않으며 해당 보류 판정을
변경하지 않는다.

- 최종 `npm run check` 통과: secret scan, app typecheck, Agent Host build,
  lint, 전체 Vitest, Next.js production build, Gateway/Host restart
- 전체 Vitest: 148 files passed, 1 skipped; 1,149 tests passed, 1 skipped
- 전체 Playwright: desktop/tablet/mobile 82 passed, viewport별 의도된
  62 skipped. dual workspace 선택, Coder worktree 권한, Files/terminal
  viewport와 serious accessibility gate 포함
- `work-runtime-executor.test.ts`: fake Coder Runtime → 실제 Host Git RPC →
  exact Attempt commit/artifact → managed Files preview 통합, malformed output
  write 0건
- `worktree-artifact-evidence.test.ts`와 `orchestrator.test.ts`: 관리
  workspace 상대경로 재읽기, exact hash/byte 검증, mismatch/unsafe path
  content 비노출, 명시적 dependency Verifier와 독립 Verifier에만
  메모리 evidence 전달
- `launcher-script.test.ts`: 표준 `dev:agent-cloud`가 Codex와 local Git만
  명시적으로 opt-in하고 terminal/Forge/remote push는 켜지 않음을 검증
- `connection-service.test.ts`: GitHub/GitLab fixed origin, redirect 거부,
  인증 probe mapping, revision 충돌, Registry persistence, public redaction,
  setup secret staging/discard
- Playwright Forge Settings: GitHub 401 인증 거부→Token 재입력→ready→commit,
  commit payload의 credential 비포함, desktop/tablet/mobile의 하단 action
  고정·가로 overflow 0·critical/serious 접근성 위반 0
- Playwright Work→Forge: 완료 Work 자동 복원, exact R2 payload/hash 검토,
  승인 후 safe receipt와 Draft PR/MR link 표시, 실행 요청의
  credential/password/token 비포함을 desktop/tablet/mobile에서 검증
- `forge-host-runtime.test.ts`, `server.forge.test.ts`, Forge route test:
  opt-in Host runtime, exact connection revision, Host-owned credential
  resolution, RPC validation/idempotency, prepare write 0건, execute exact
  approval과 safe public receipt 검증
- `trusted-git-executor.push.test.ts`, `git-push-stage.test.ts`,
  `credential-isolated-git-push.test.ts`: executable attestation, 고정 HTTPS
  origin, credential argv/config/result 비노출, exact stage identity/TTL,
  one-shot path claim, source commit 검증과 CAS push
- `test:forge:push-host-crash`: 실제 Host process 1회 강제 종료, synthetic
  remote push 1회, 중복 0, restart recovery와 replay stable
- Playwright Forge push→Draft: desktop/tablet/mobile에서 각각 exact R2
  2단계 승인, workspace revision 포함, credential/absolute path 비노출,
  viewport overflow 0
- `durable-work-coordinator.test.ts`: 실제 Web persistence + HTTP RPC +
  SQLite Host에서 specialist 2명/verifier/Main synthesizer를 3회 연속 완료,
  exact Agent/Provider/Model/usage, revision 원본 불변, Host 재시작 history 복원
- `public-orchestration-projection.test.ts`와 Run API test: ownership mismatch,
  dangling reference fail-closed, no-store, unknown Run Host 조회 0,
  prompt/path/hash/fence browser 비노출
- `server.orchestration.test.ts`: RPC replay, thread isolation, revision lineage,
  real DB close/reopen interruption
- `ac05-first-run.test.ts`: Local/Codex/verifier provenance, fallback, cancel usage,
  budget, approved draft flow
- `approved-forge-writer.test.ts`: exact approval, protected action, crash
  reconciliation, webhook replay, budget exhaustion
- `github-forge-adapters.test.ts`: GitHub.com/GHES read/write parity
- `gitlab-read-adapter.test.ts`: GitLab.com/self-managed read conformance
- `host-database-v8-upgrade.test.ts`: upgrade/failure restore/rollback/write guard
- `test:ac05:preflight`: 통과/역할 뒤바뀜/GitHub parity/secret reference
  비노출/Coder 권한/source workspace 누락 6개 case, external call 0,
  remote write 0
- `ac05-readiness.test.ts`, Settings route test, Playwright Registry:
  CLI preflight의 Coder/workspace/Forge 조건과 safe workspace projection,
  exact 편집기 이동, desktop/tablet/mobile overflow 0과 serious
  accessibility violation 0

## 운영 전 확인

1. Agent Host를 중지한다.
2. 현재 DB backup 정책을 확인한다.
3. `npm run upgrade:agent-host:v8`을 명시적으로 실행한다.
4. Settings → Agent Registry → Git 저장소에서 GitHub 또는 GitLab 연결을
   등록하고 read probe를 확인한다. 계정 비밀번호가 아니라 최소 권한
   Access Token을 브라우저 입력란에 넣으며 원문은 저장 뒤 다시 표시되지
   않는다.
5. 테스트 전용 repository, workspace 상대경로, source commit SHA와 새
   source branch를 정한다. 기존 branch 갱신이면 현재 remote SHA도 확인한다.
6. 일반 Work와 Coder local worktree는 `npm run dev:agent-cloud`로
   Codex/Git runtime을 함께 시작한다. 실제 remote write canary 때만
   `npm run dev:agent-cloud:forge-push` 또는 전체 기능용
   `npm run dev:agent-cloud:full`로 Forge/push를 추가 활성화한다.
7. 완료된 Work의 `Draft PR/MR 준비`에서 exact payload/hash를 확인하고
   사용자가 해당 R2 remote write를 승인한다.
8. 현재 GitHub parity 대상에서 `npm run preflight:ac05:first-run`이
   blocker 0으로 통과하는지 확인한다. GitLab HTTPS 전환 뒤에는
   `npm run preflight:ac05:first-run:gitlab`도 실행한다.
9. 실제 등록 Research provider/Codex/verifier Run, 실제 Codex Coder
   artifact와 같은 Run의 GitHub branch push/Draft PR #2는 통과했다.
   GitLab Draft MR은 서버가 HTTPS로 전환된 뒤 별도 재개한다.
10. remote branch/MR 중복 0과 credential leak 0을 확인한다.

GitLab HTTPS 전환 또는 그 범위의 명시적 제외 결정과 실제 외부 mutation
타이밍의 Host-crash 결합 canary 전에는 schema v8 전체 구현을
production-ready로 표시하지 않는다.
