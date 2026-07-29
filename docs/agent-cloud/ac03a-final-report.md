# AC-03A Host-owned Codex JSONL Runtime 완료 보고서

상태: **완료**

검증일: 2026-07-23

## 완료 범위

AC-03A는 Windows 개인 서버에서 Codex CLI의 비대화형 JSONL 실행 수명을
Next.js 요청과 분리하고, Agent Host가 durable RuntimeSession과 terminal
정산을 소유하는 첫 production-safe vertical slice다.

- protocol v3, SQLite schema v5와 offline migration/rollback
- 메모리 전용 prompt broker와 authenticated binary stage
- immutable Codex bundle, restricted LocalService Broker와 N-API channel
- Job Object descendant 소유, suspended arm/resume와 exact empty proof
- RuntimeSession controller journal, fence/CAS, outbox와 idempotency
- strict UTF-8 JSONL parser, framed log, redaction과 raw stderr suppression
- runtime-exit ACK와 controller ID/sequence binding
- cancel, Host crash, Broker crash의 orphan-0 처리
- Store pending → assistant/Usage → terminal delivery ack exactly-once 정산
- 명시적 Runtime opt-in과 기본 fail-closed launcher

PTY/xterm, 브라우저 대화형 로그인, Gemini/Claude/Antigravity parity,
write-capable workspace, worktree와 Forge write는 포함하지 않는다.

## 핵심 실행 경계

prompt와 canonical workspace 원문은 browser payload, argv, SQLite, outbox,
framed log와 export에 저장하지 않는다. prompt는 Host 메모리에서 해시와 UTF-8
byte count로 결합된 뒤 child stdin으로만 전달하며 소비·실패·만료 시 zeroize한다.
credential 원문은 Broker로 복사하지 않고 사용자 제한 token의 기존 로그인
경계에서만 사용한다.

Broker는 immutable bundle의 고정 entrypoint를 suspended 상태로 unnamed Job에
귀속한다. Host의 durable arm commit 전에는 resume할 수 없다. process exit 뒤
Host가 exact controller-bound `runtime-exit-ack`를 반환하고, journal의
termination/empty transaction과 terminal delivery가 수렴해야 완료로 정산한다.

## 실제 canary

| canary | 결과 | 실제 telemetry |
|---|---|---|
| Low-level Broker Codex | JSONL terminal, 고정 응답, exit 0 | input 12,208 / output 14 |
| Agent Host Codex | session completed, controller empty, terminal claim 1 | input 12,226 / cached input 12,032 / output 11 |
| Store settlement | assistant completed 1, Usage 1, terminal ack 1 | input 12,506 / output 11 |
| Actual cancel | Broker cancellation, exact root orphan 0 | 측정 불가 |
| Actual Host crash | forced Host exit, exact root orphan 0, service 생존 | 측정 불가 |
| Actual Broker crash | Job-close, exact root/Broker orphan 0, service 재시작 정상 | 측정 불가 |

telemetry가 없는 failure-injection 실행은 `unavailable`로 기록하며 추정하지
않았다. 위 값은 각각 독립 실행의 측정치이므로 합산 사용량으로 해석하지 않는다.

## 설치 및 보안 증거

- Broker SHA-256:
  `BA2B1FA71EB1328E705A7D8DC569FCE62739C8C2749A4A6C708921FC1CC1D25E`
- N-API addon SHA-256:
  `764f4427168c9263b79361e173c1dff6cddb79592bc5f770634f98c3aecd8d23`
- `SERVICE_SID_TYPE_RESTRICTED`, protected DACL, remote client rejection
- authenticated client SID/PID/creation-time와 FILETIME uint64 binding
- immutable bundle/addon ACL, shell/PATH lookup 없는 fixed entrypoint
- secret scan 통과, 실제 사용자 DB/JSON을 migration/E2E에 사용하지 않음

서비스 probe의 `runtimeLaunchEnabled:false`, `productionReady:false`는
switch 없이 launcher를 직접 실행하는 fail-closed 상태다. 개인 비서의 표준
`npm run dev:agent-cloud` package command는 `-EnableCodexRuntime`과
`-EnableGitRuntime`을 명시적으로 전달한다. terminal, Forge와 원격 push는
여전히 별도 opt-in이다.

## 최종 gate

- `npm run check`: secret scan, typecheck, Agent Host build, lint,
  Vitest 93 passed files / 921 passed tests(1 file/1 test 의도된 skip),
  Next.js production build와 Gateway restart 통과
- `npm run test:e2e`: 67 passed / 56 viewport-specific skipped
- Settings Agent editor desktop/tablet/mobile 회귀 통과
- serious accessibility gate와 업무 진행률 `progressbar` 통과
- `git diff --check` 통과
- 실제 Codex cancel/Host crash/Broker crash exact orphan 0

## 후속 단계

AC-03A 완료는 AC-03 전체 완료가 아니다. 다음 순서는 다른 CLI adapter parity,
지속형 PTY/terminal attach, worktree 격리, 그 뒤 AC-04 Git/Forge와 AC-05
멀티 Agent 오케스트레이션이다. 기본 Runtime opt-in을 일반 사용자 설정으로
승격하는 rollout 결정도 별도 단계에서 수행한다.

## 기본 DB의 pre-spawn 중단 복구

2026-07-28에는 실제 Runtime process가 만들어지기 전 Host가 종료되어
`starting`으로 남은 기본 DB 세션 한 건을 직접 SQL 수정 없이 복구했다.
복구는 다음 조건을 모두 만족할 때만 허용한다.

- 인증된 Windows Runtime Broker가 stale 세션의 마지막 갱신보다 나중에
  새 프로세스로 시작됨
- 세션의 process/controller/output/checkpoint/terminal commit이 모두 없음
- 이전 Host lease와 PID가 종료됐고 현재 scheduler fence가 유효함
- online writer 표식의 단일-link 파일 identity, exact 파일명/JSON metadata,
  기록 PID 부재가 유지보수 게이트 안에서 두 번 확인됨

관리자 경계 회전은 Broker를 먼저 중지해 Job handle을 닫고, exact Agent Host
entrypoint와 private port를 재검증한 뒤 실패 안전 Host만 종료하고 Broker를
재시작한다. `recover:agent-host-writer`는 이 검증을 통과한 종료 Host 표식만
회수하며 live·malformed·permission-obscured 표식은 그대로 두고 fail
closed한다.

기본 DB 재기동 결과 대상 RuntimeSession
`work:d095291f-cbc9-4a76-9101-a1ce261d9664`는 generation 1과 output sequence
0을 유지한 채 `interrupted`, failure
`runtime_tree_termination_confirmed`, version 3으로 정규화됐다. 재기동 뒤
active session/controller와 non-empty controller는 모두 0이고 Host health는
`ok`였다. 복구 전 DB는
`.ari-build/default-db-recovery-backup/ari-agent-host-before-20260728-163318.db`
에 SQLite online backup으로 보존했다.
