# AC-06 Web Agent IDE Beta 완료 보고서

상태: **Beta acceptance AC06-01~09 통과**

기준일: 2026-07-29

## 판정

AC-06 Beta는 Ari의 기존 Chat/Work 화면을 Agent 작업용 Web IDE로 확장한다.
브라우저는 제어·표시 계층이며 terminal, Provider, Git/Forge와 Agent 실행은
계속 서버 PC의 Agent Host 경계에서 수행한다.

이번 Beta에서 AC06-01~09를 자동 E2E, 접근성 검사, 기존 UI 회귀와 실제
Host-owned Terminal canary로 검증했다. AC-07의 원격 공개·device 인증과
AC-08의 배포 가능한 Agent marketplace는 시작하지 않았다. managed browser
runtime이 필요한 Browser Lab도 임의 iframe으로 대체하지 않았으며 Beta 후속
확장으로 남긴다.

## 구현 범위

### Workbench와 화면

- Project/Conversation별 재귀형 pane tree와 version 1 local layout
- Run, Agents, Files, Terminal, Inbox, Review, Repositories, Usage surface
- 가로·세로 split, keyboard/pointer resize, tab 이동, merge, close, maximize,
  layout reset과 refresh restore
- `Alt+1`~`Alt+8` 화면 이동, `Ctrl+Shift+\`/`Ctrl+Shift+-` split,
  `Ctrl+Shift+W` close, `Alt+Shift+M` maximize, `F6` pane focus
- 360px, 768px와 desktop에서 viewport를 벗어나지 않는 독립 panel scroll

layout에는 pane/surface 식별자만 저장하며 prompt, credential, terminal
원문이나 서버 절대경로는 저장하지 않는다.

### 실행 이해와 검토

- Run의 Task dependency를 단계형 DAG로 표시
- Run/Task/Attempt/Agent session의 상태, provider, runtime, model, reasoning,
  elapsed와 usage source 표시
- Inbox에서 exact Run approval을 검토·승인하고 원래 대화와 Run으로 이동
- Review에서 verifier evidence, artifact media/byte/hash, Git branch/commit,
  Forge action과 여러 Attempt의 provenance 비교
- Agent fleet, Repository/Workspace/Artifact와 측정 가능/불가능 usage를
  Host/Web 상태에서 투영
- running, waiting, approval, failed, recovery와 completed를 색상뿐 아니라
  label, icon, text로 구분

### Provider와 Agent 설정

- 기존 API/CLI 타입별 Provider 연결·probe·model sync와 오류 수정 흐름 유지
- Agent 역할, automatic/manual 모델 정책과 capability 편집 유지
- Agent 변경을 같은 family의 새 revision으로 생성
- 과거 revision을 원본 변경 없이 새 revision으로 복원하고 현재 활성 상태 유지

## Acceptance evidence

| ID | 결과 | Evidence |
|---|---|---|
| AC06-01 | 통과 | pane split/resize/move/merge/close/maximize/refresh restore E2E |
| AC06-02 | 통과 | keyboard shortcut, pane focus, Inbox exact approval, axe gate |
| AC06-03 | 통과 | Run, Inbox, Review와 fleet의 상태 label/icon/text assertion |
| AC06-04 | 통과 | 360/768/desktop blocking overflow 0 |
| AC06-05 | 통과 | Project/Conversation scoped layout, Run ownership, file preview isolation 회귀 |
| AC06-06 | 통과 | API/CLI Provider wizard, probe/model sync, failure correction와 a11y 회귀 |
| AC06-07 | 통과 | role/manual/auto/version/disable와 historical rollback E2E |
| AC06-08 | 통과 | 기존 대화의 immutable Chat/Work와 새 draft 전환 E2E |
| AC06-09 | 통과 | Agent별 role/provider/runtime/model/reasoning/status/elapsed/usage source assertion |

## 실행한 검증

- `npm run typecheck` — 통과
- `npm run lint` — 통과
- `npx playwright test tests/e2e/agent-cloud-web-ide.spec.ts`
  — 7 passed, viewport 중복 8 skipped
- 기존 baseline/feedback/Phase 1/files/registry desktop 회귀
  — 45 passed
- `npm run test:agent-host:terminal-canary` — 통과
  - 서로 다른 실제 shell process 2개
  - distinct root process, 동일 process warm attach
  - 연속 output, secret redaction
  - restart 상태 보존, automatic respawn 0
  - controller empty 2건
- `npm run check` — 통과
  - secret scan: non-fixture credential 후보 0
  - Vitest: 148 files / 1,167 tests passed
    (의도된 1 file / 1 test skipped)
  - Next.js production build: 통과
  - Gateway restart: Host PID/identity/lease epoch 유지, durable event 복구

Terminal canary의 token/cost usage telemetry는 제공되지 않아
`unavailable`이다. 실제 Provider token을 추정하거나 0으로 표시하지 않는다.

## Schema, 보안과 rollback

- Agent Host schema v8과 Ari JSON v4에는 변경이 없다.
- Agent revision 복원은 기존 revision을 수정하지 않고 신규 revision을 만든다.
- Workbench layout은 browser localStorage의 version 1 비밀 비포함 UI 상태다.
  문제가 있으면 해당 scope의 `ari-workbench-layout:v1:*` 항목을 지우거나
  `IDE 배치 초기화`를 선택해 기본 single pane으로 되돌릴 수 있다.
- browser는 terminal process, credential, Git 실행권한을 직접 소유하지 않는다.
- exact approval, Run ownership, no-store projection과 usage source 계약을
  약화하지 않았다.

## 알려진 제한과 다음 단계

- Browser Lab은 Agent Host가 소유하는 managed browser runtime이 준비된 뒤
  별도 acceptance로 추가한다.
- 원격 모바일 접속과 device pairing은 AC-07 범위다. 현재 loopback-only다.
- custom Agent package 평가·publish·promotion은 AC-08 범위다.
- Gemini/Claude/Antigravity 전체 CLI parity와 HTTP-only GitLab의 실제 MR
  canary는 기존 미완료 외부 조건이며 AC-06 UI가 완료된 것으로 대체하지 않는다.
