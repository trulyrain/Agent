# AC-03B Host-owned Shell Terminal 실행 규격

상태: **Web 비활성 vertical slice + native ConPTY/Job primitive 검증 — production schema v6와 Broker terminal channel은 아직 비활성**

## 목표와 범위

AC-03B는 Agent Host가 소유하는 지속형 shell terminal 하나를 정의한다. 브라우저는
terminal process를 직접 만들지 않고 authenticated Gateway를 통해 create, attach,
detach, resize, input, signal, terminate를 요청한다. 새로고침 뒤 동일 process와
generation에 재연결하며, 재시작 뒤에는 실제 상태를 `running`, `history-only`,
`interrupted`로 구분한다.

첫 slice는 Windows shell profile만 지원한다. Codex/Gemini/Claude/Antigravity의
대화형 로그인과 CLI별 structured adapter, pane split, worktree와 remote Forge는
포함하지 않는다.

## 순서와 activation gate

1. protocol/schema와 negative contract test
2. SQLite schema v6 migration/rollback과 restart round-trip
3. TerminalSession state/outbox/idempotency
4. framed byte log, checkpoint, torn-tail/gap recovery
5. prompt 없는 fake terminal supervisor와 slow-client test
6. Host RPC/Gateway와 public projection
7. keyboard-accessible Web terminal surface와 refresh attach
8. 사용자 승인 뒤 `node-pty`/ConPTY 설치와 실제 process audit

앞 단계가 실패하면 다음 단계로 넘어가지 않는다. native dependency가 없거나 ABI가
맞지 않으면 terminal create는 process/DB mutation 전에 명시적으로 실패하고 기존
Chat/Work는 계속 동작해야 한다.

## TerminalSession v1

TerminalSession은 다음 durable identity를 가진다.

- `terminalSessionId`, `projectId`, `workspaceBindingId`, 선택적 `agentSessionId`
- `shellProfileId`, `relativeCwd`; absolute path, executable, argv는 public
  request/response에 없음
- `generation`, `state`, `nextOutputSequence`, `lastCheckpointSequence`
- ephemeral `processId`는 public DTO에 없음
- `createdAt`, `updatedAt`, `lastAttachedAt`, `lastOutputAt`, terminal exit metadata

상태는 다음과 같다.

```text
starting -> running -> terminating -> exited
                  \-> failed
                  \-> interrupted
interrupted/history-only -> terminal state only, automatic respawn 0
```

`history-only`는 transcript를 읽을 수 있지만 process가 없고 input/resize/signal을
받지 않는 projection이다. Host restart가 active process를 보존할 수 없는 첫
slice에서는 active session을 `interrupted`로 원자 정규화하고 자동 재실행하지
않는다.

## Output와 attach

- output frame은 `generation + sequence + channel + sanitized UTF-8 bytes`에 묶인다.
- sequence는 generation 안에서 1부터 연속 증가한다.
- client는 마지막 cursor 이후 bounded delta를 요청한다.
- cursor가 너무 오래됐거나 generation이 다르면 `snapshot-required`를 반환하고
  임의로 누락된 delta를 이어 붙이지 않는다.
- raw PTY bytes 전체를 SQLite row로 저장하지 않는다. framed append log와 atomic
  checkpoint를 사용하고 DB에는 hash, byte count, cursor와 reference만 둔다.
- slow client의 socket/backpressure는 다른 terminal, Host lease, scheduler를
  막지 않는다.

## 입력과 제어

- input은 authenticated same-origin의 transient request이며 DB, outbox, log,
  error와 browser response에 echo하지 않는다.
- input chunk는 16 KiB 이하, resize는 columns 20–500 / rows 5–200으로 제한한다.
- signal은 첫 slice에서 `interrupt`, `break`, `eof`만 허용한다.
- terminate는 idempotency key와 current generation을 요구하고, process tree empty
  proof가 없으면 성공으로 표시하지 않는다.
- public caller는 executable, argv, environment, absolute cwd, process ID와 OS
  signal 번호를 선택할 수 없다.

## 보안과 개인정보

- shell profile은 server Registry의 versioned allowlist에서만 선택한다.
- canonical workspace는 Host가 `workspaceBindingId + relativeCwd`로 다시
  해석하고 traversal, reparse/symlink/junction escape를 거부한다.
- environment는 positive allowlist이며 Provider/Git/remote credential을 child에
  전달하지 않는다.
- output redactor는 chunk 경계를 넘어 secret canary를 탐지한 뒤에만 durable/public
  frame을 만든다. redaction 실패나 invalid UTF-8은 raw fallback 없이 terminal을
  fail closed한다.
- input/output 원문을 exception interpolation, telemetry label 또는 audit event에
  넣지 않는다.

## 계약 단계 완료 조건

- strict schema가 unknown field, absolute path, executable/argv/env와 잘못된
  generation/cursor/size를 거부한다.
- create/attach/input/resize/signal/terminate의 request/result가 versioned다.
- input이 포함된 request를 stringify/inspect/persist하지 않는 서비스 경계가
  후속 단계에서 검증 가능하도록 raw input 타입을 별도 분리한다.
- 기존 Agent Host protocol v3/schema v5와 AC-03A 테스트가 회귀하지 않는다.

## 현재 검증 증거

2026-07-24 현재 native process를 시작하지 않는 Web까지의 vertical slice는 다음을
통과했다.

- TerminalSession v1, output frame/cursor, create/list/get/attach/detach/input/
  resize/signal/terminate와 `terminal.status` strict Zod 계약
- executable, argv, environment, absolute cwd, process ID와 unknown field 주입 거부
- detached schema v6의 `terminal_sessions`, `terminal_output_checkpoints`,
  `terminal_commands`; raw input column 0
- stopped Host exact-v5 preflight, 독립 backup/permit, post-image 검증, 수동
  rollback과 startup maintenance gate
- state monotonic trigger, immutable binding, session/command CAS, idempotent
  command reservation과 restart normalization
- framed output의 strict UTF-8, chunk-boundary redaction, 연속 sequence,
  checkpoint, torn-tail/gap 및 stale cursor 처리
- prompt 없는 fake supervisor의 병렬 session, bounded attach와 slow-client 격리
- Agent Host RPC port, typed Next.js client, authenticated same-origin
  project/workspace/session Gateway
- bootstrap의 안전한 terminal capability/workspace projection. canonical
  `rootPath`는 browser payload에 포함하지 않음
- 키보드 접근 가능한 우측 terminal panel의 workspace 선택, session tab,
  bounded polling attach, transient input, interrupt, terminate, detach와 명시적
  비활성 이유
- 집중 검증 **17 files / 141 tests**, app typecheck와 전체 lint 통과
- production build 기반 terminal 비활성 surface의 desktop/tablet/mobile
  Playwright **3/3 통과**: viewport 이탈 0, critical 접근성 위반 0, 비활성 상태의
  create mutation 0, close 뒤 `aria-hidden`/`inert` 적용
- network fixture로 sanitized attach frame을 공급한 xterm 활성 surface의
  desktop/tablet/mobile Playwright **3/3 통과**: ANSI 출력, cursor polling,
  managed workspace 표시와 critical 접근성 위반 0
- `@xterm/xterm` 6.0.0과 `node-pty` 1.1.0 설치. Node 20/Windows x64에서 고정
  PowerShell executable, 임시 workspace, 최소 environment의 ABI-only ConPTY
  canary가 input/resize/bounded output/exit 0을 검증
- ABI canary는 `nodeProcessNaturalCleanupVerified=false`,
  `treeEmptyProof=false`, `productionReady=false`를 명시한다. 재현된 node-pty
  Windows cleanup 지연 때문에 직접 production supervisor로 승격하지 않음
- TerminalSession identity에 server-owned `workspaceBindingRevision`을 추가하고
  schema v6 immutable trigger, create request hash, Host RPC와 Gateway 응답에
  고정. browser가 revision을 보내면 400, stale Host revision은 409
- canonical workspace는 bounded memory-only one-shot claim으로만 process
  supervisor에 전달. receipt/JSON/inspect에는 hash와 byte count만 남으며
  session/generation/project/workspace revision/shell/cwd/dimensions drift를 거부
- metadata-only Broker terminal control 계약은 executable/argv/environment/path를
  거부하고 process-free `prepared`, ConPTY, Job-before-resume, remote handle 0,
  exact empty proof를 요구
- 설치본과 Provider를 사용하지 않는 native ConPTY/Job canary 통과:
  `CreatePseudoConsole`, creation-time Job binding, input, resize, bounded output,
  tree-empty를 고정 synthetic child와 OS 임시 workspace에서 검증. 이 receipt는
  `runtimeLaunchEnabled=false`, `productionReady=false`
- 현재 revision/claim/control 변경 뒤 terminal/Gateway 집중 **12 files/62 tests**,
  schema v6 migration/rollback 집중 **6 files/60 tests** 통과
- terminal create는 system-managed + writable workspace만 허용하며 linked-folder와
  read-only binding은 Host 호출 전에 409로 거부
- secret scan 통과. 설치 시 npm이 high severity 3건을 요약했으나 상세 audit는
  외부 audit service로 dependency metadata를 보내는 별도 승인 전까지 미수행
- 전체 gate 통과: secret scan, app typecheck, Agent Host build,
  전체 lint, Vitest **112 files/1007 tests** 통과(1 file/1 test 의도된 skip),
  Next.js production build와 Gateway restart의 Host PID/identity/lease epoch 유지.
  단일 `npm run check` 호출은 5분 tool timeout 뒤 같은 하위 gate를 분리 실행해
  각각의 종료 코드와 결과를 확인했다.

2026-07-25 authenticated Broker terminal channel의 코드 경계는 다음까지
추가 검증했다.

- Codex JSONL의 `ARI2RUN00`과 분리된 `ARI2TERM0` command, 고정 1024-byte
  launch control과 `ARTM` framed data ABI를 추가했다. absolute workspace는
  one-shot owned buffer로만 전송되고 control/JSON/inspect에는 hash와 byte
  count만 남는다.
- Host channel은 suspended `process-start`를 받은 뒤
  `terminal_controllers` journal의 arm commit과 durable proof가 성공해야만
  resume frame을 보낸다. output/input/resize/signal/terminate/exit-ack는
  launch binding hash와 독립 sequence로 검증한다.
- schema v6에 immutable controller binding, monotonic state,
  CAS와 exact Job-empty proof ledger를 추가했다. schema/migration/controller
  집중 3 files/12 tests와 terminal transfer/channel/supervisor 집중
  4 files/8 tests를 통과했다.
- native Broker는 allowlisted `powershell-default`만 고정 OS 경로로 해석하고
  restricted client token, canonical workspace/cwd, ConPTY,
  creation-time Job list, suspended arm/resume, bounded output,
  tree-empty와 exit ACK를 구현한다. pipe instance는 worker별로 분리하고
  서비스 stop 시 모든 channel을 끊은 뒤 worker를 join한다.
- native 서비스는 `/W4 /WX`로 빌드됐으며 작업공간 산출물 SHA-256은
  `8e92e54fad1132728c93b3ba025cba3e5af3a8d0ef9cde7d7060a706cb3a32fd`다.
- 2026-07-25 관리자 설치 뒤 설치/작업공간 Broker SHA-256이 모두
  `8e92e54fad1132728c93b3ba025cba3e5af3a8d0ef9cde7d7060a706cb3a32fd`
  로 일치한다. authenticated ConPTY input/resize/output/terminate/tree-empty
  canary가 통과했다.
- schema v6를 정식 `AgentHostDatabase` schema로 승격하고, 기존 v5는 오프라인
  backup/permit/rollback 없이는 자동 변경하지 않는다. terminal runtime assembly는
  Broker attestation과 명시적 `ARI_WINDOWS_TERMINAL_LAUNCH=1`이 모두 있어야
  활성화된다.
- Gateway가 검증한 absolute managed workspace는 browser/RPC JSON이 아니라
  authenticated bounded binary staging과 one-shot claim으로 전달된다. exact
  retry는 같은 receipt를 반환하고 revision/path drift는 거부한다.
- `test:agent-host:terminal-canary`에서 서로 다른 workspace의 실제 PowerShell
  2세션, distinct PID, 동일 PID warm attach, 연속 output, secret redaction,
  controller empty 2건, restart interrupted 보존과 자동 respawn 0을 통과했다.
- `test:agent-host:terminal-host-crash`에서 Agent Host 강제 종료 뒤 exact root
  orphan 0과 Broker pipe disconnect의 Job cleanup을 통과했다.
- 전체 회귀는 Vitest 115 files/1019 tests 통과(1 file/1 test 의도된 skip),
  lint, app/Host typecheck, Next production build, secret scan과 schema v6
  Gateway restart의 Host PID/identity/lease/event 보존을 통과했다.

따라서 AC-03B는 완료다. shell byte 수는 usage token으로 환산하지 않으며 실제
usage telemetry는 `unavailable`로 유지한다. 기본 launcher는 여전히 명시적
`-EnableTerminalRuntime` 전에는 shell process를 시작하지 않는다.

## AC-03B 완료 조건

- 서로 다른 managed workspace의 shell terminal 2개 병렬 실행
- browser refresh 뒤 동일 process/generation과 누락 없는 warm attach
- Host restart 뒤 history-only/interrupted를 오표시하지 않고 자동 respawn 0
- slow client에도 다른 terminal과 scheduler가 계속 진행
- cancel/terminate/Host crash 뒤 descendant와 handle orphan 0
- transcript/browser/server log의 secret canary 0
- 실제 사용량 telemetry가 없으면 `unavailable`; shell byte 수를 token으로 추정 0
