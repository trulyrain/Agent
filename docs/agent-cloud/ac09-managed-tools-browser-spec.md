# AC-09 Managed Tools & Browser Runtime 실행 규격

상태: **AC-09A~G loopback 코드 기준선 구현, 운영 completion gate 진행 중**
작성 기준일: 2026-08-02

## 1. 목표

AC-08의 Tool/MCP registry는 package가 요청할 수 있는 capability와 신뢰 가능한
server reference만 등록한다. AC-09는 이 선언을 실제 Agent 실행과 연결하되,
브라우저 입력이나 Agent package가 process 설치, credential, network, workspace,
approval 권한을 스스로 확대하지 못하게 한다.

Web은 설정과 관측 surface다. Tool process, MCP transport, browser automation,
credential 해제, invocation lease와 output 검사는 모두 Agent Host가 소유한다.

## 2. 구현 순서

```text
AC-09A managed runtime binding / fail-closed readiness
  -> AC-09B set-only credential slot + probe
  -> AC-09C supervised MCP process / invocation journal
  -> AC-09D managed Browser session / artifact capture
  -> AC-09E Settings / Workbench UI
  -> AC-09F orchestrator tool loop / approval / usage
  -> AC-09G recovery, security, responsive E2E
```

앞 단계의 부정 테스트가 실패하면 다음 단계를 완료로 표시하지 않는다.

## 3. AC-09A 계약

`ManagedToolRuntimeRegistry`는 Agent Host의 versioned aggregate다. 각 profile은 다음을
exact snapshot으로 고정한다.

- `toolId`와 `capabilityRegistryRevision`
- `built-in | mcp-stdio | mcp-http` adapter 종류
- stdio의 `server-command:*` reference 또는 HTTP의 exact HTTPS origin
- 값이 아닌 논리적 `credential-slot:*` ID
- `none | read` workspace access와 approval policy
- runtime revision, health state와 probe 시각

등록 직후 runtime은 반드시 `unprobed / probe_required / dispatchReady=false`다.
사용자 비활성 profile은 `disabled / disabled_by_user / dispatchReady=false`다.
R3 tool은 구성 단계에서 차단하며 R2는 모든 invocation 승인 정책만 허용한다.
capability revision, kind, command reference 또는 exact origin이 drift하면 mutation
전에 `409`로 거절한다.

GET/POST API는 loopback same-origin과 `no-store`를 강제한다. GET projection은
command reference, endpoint origin과 credential slot ID를 반환하지 않고 개수와
상태만 반환한다. AC-09A에는 probe, process spawn, network request, credential 해제,
Tool invocation이 없으므로 `dispatchReady=true`를 만들 수 있는 공개 명령도 없다.

## 4. AC-09B credential와 probe

- raw credential은 loopback same-origin set/replace 요청에서만 받고 브라우저로 다시
  반환하지 않는다.
- OS 계정에 묶인 암호화 저장소에는 값, Host state에는 slot ID/revision/configured
  상태만 둔다.
- CLI/browser 로그인은 서버 PC에서 사용자가 수행하며 Ari가 비밀번호를 받지 않는다.
- probe는 exact adapter bytes/reference와 capability revision을 다시 검증하고 bounded
  timeout, redirect 거부, TLS/origin 고정, 중앙 redaction을 적용한다.
- 한 runtime probe 실패가 다른 Provider/Tool catalog를 중단하지 않는다.

## 5. AC-09C invocation

- invocation은 `Run/Task/Attempt + package digest + tool/runtime revision + policy hash`에
  결합한 durable lease를 가진다.
- 승인 payload hash가 바뀌거나 Attempt generation이 오래되면 실행하지 않는다.
- process는 서버 등록 command reference만 해석하며 browser가 argv/path/env를 보내지
  못한다.
- child environment는 allowlist, workspace는 canonical/real path와 junction 경계를
  검증하고 기본 read-only다.
- timeout/cancel/Host crash 뒤 orphan 0, stale completion 0, idempotent replay 중복 0을
  검증한다.
- raw tool output은 bounded framing, UTF-8/schema 검증, redaction을 통과한 뒤에만
  artifact/evidence가 된다.

## 6. AC-09D managed Browser

Browser session은 Agent Host가 소유하며 tab/session ID, exact origin allowlist,
navigation/action lease와 artifact hash만 durable state에 둔다. cookie, password,
storage token, raw page credential은 Web 응답·log·transcript에 포함하지 않는다.
Workbench의 browser surface는 screenshot/DOM-safe projection과 명시적 승인 요청만
보여준다. arbitrary download/extension 설치와 로컬 브라우저 프로필 재사용은 별도
정책 전에는 금지한다.

## 7. 완료 판정

AC-09 전체 완료는 다음 evidence가 모두 있을 때만 가능하다.

- 등록 capability → credential/probe → supervised invocation의 exact revision chain
- 승인 없는 R2/R3, 미등록 command/origin, secret-shaped input, redirect와 traversal 차단
- restart/cancel/crash 뒤 duplicate invocation 0, stale settlement 0, process orphan 0
- Chat의 허용된 동기식 read-only tool과 Work 하위 Agent tool 진행 이력
- UI에서 실제 readiness/승인/경과/사용 Agent·Provider·Model·Tool revision 표시
- desktop/tablet/360px keyboard/focus/overflow E2E
- secret canary가 browser/log/argv/transcript/SQLite export에서 0

## 8. 2026-08-02 구현 상태

- set-only Tool credential은 OS 계정 암호화 저장소에만 원문을 두고 Host에는
  slot/configuration revision/configured metadata만 기록한다.
- MCP HTTPS는 exact origin, redirect 거부, bounded probe/invocation과 credential
  header 격리를 적용한다. probe 뒤 별도 activate 전에는 dispatch되지 않는다.
- invocation은 Run/Task/Attempt/package/policy/runtime snapshot과 input hash/count에
  결합되고, R2/항상 승인은 exact payload hash에서 중단한다. raw input/output은
  durable state와 Web projection에 저장하지 않는다.
- 취소 또는 Host 재시작 뒤 terminal state를 늦은 adapter 결과가 덮어쓰지 못한다.
- managed Browser session/origin/tab hash와 content-addressed artifact 계약, read-only
  Workbench projection이 연결되었다.
- Agent Studio는 capability transport, credential, probe, activate 상태를 표시하며
  Workbench는 Tool/Browser 상태와 Agent·Provider·Model·revision을 표시한다.

## 9. 운영 완료 gate 결과

다음 항목은 코드 interface나 synthetic test만으로 완료라고 주장하지 않았으며,
2026-08-02 실제 격리 canary까지 확인했다.

- 서버 등록 `mcp-stdio` adapter의 실제 Windows Job Object supervision은 관리자 승인
  설치 뒤 probe 1회, invoke 3회, cancel/Host crash exact root·descendant orphan 0,
  credential output leak 0을 통과했다.
- production Browser adapter의 실제 navigation과 screenshot/DOM-safe capture positive
  canary는 통과했다. Host 강제 종료 시 실제 Chromium descendant 3개/orphan 0도
  통과했다. package digest와 exact HTTPS origin에 묶인 DPAPI cookie가 실제 Chromium
  request에 전달되며 HttpOnly·Secure·SameSite=Strict 속성을 유지했다. safe DOM,
  SQLite, artifact, process argv와 DPAPI ciphertext에서 원문 누출 0을 확인했다.
  adapter는 명시적 서버 플래그가 없으면 session 생성을 fail closed한다.
- package-bound Work Agent의 구조화 Tool call production composition은 연결됐다.
  result artifact/private read, exact allowlist, 병렬 호출과 요청별 usage를 검증했다.
  2026-08-02 실제 Codex CLI `gpt-5.4-mini` 모델→Host Tool→모델 왕복도 임시
  Host/workspace에서 3회 연속 통과했다(6 model requests, 79,523 total tokens,
  authorization canary의 SQLite/artifact 원문 누출 0).
- package-bound Main Agent의 Chat 동기식 Tool도 R0/read-only runtime에 한해 연결됐다.
  실제 Codex CLI `gpt-5.4-mini` Chat→Tool→Chat 3회가 통과했고 6 model requests,
  80,545 total tokens, Web store/Host SQLite/artifact authorization canary 원문 누출
  0건을 확인했다. 답변 증거에서 exact Chat ledger를 여는 반응형 UI도 검증했다.
- MCP stdio credential output leak 0과 Browser 외부 Host crash descendant 3개/orphan
  0을 충족했다. Browser login cookie는 RPC/durable schema에 넣지 않고 Host resolver가
  session open 직전에만 해제하며, 실제 request와 비노출 canary를 통과했다.

따라서 AC09-01~09를 모두 충족해 AC-09 운영 완료로 판정한다. AC-07 DNS/TLS 실제
원격 canary와 remote bind는 별도 외부 선행조건이므로 계속 분리해 보류한다.

## 10. MCP stdio 감독 경계 후속 기준선

- MCP stdio는 서버 관리자가 설치한 command catalog의 정확한 경로·SHA-256·revision과
  bundle manifest hash를 검증한 뒤에만 해석한다. Web 요청, Tool package와 Agent 입력은
  executable, argv, environment 또는 raw credential을 지정할 수 없다.
- MCP `2025-06-18` stdio transport의 UTF-8 newline-delimited JSON-RPC와
  `initialize response -> notifications/initialized -> tools/call` 순서를 하나의 bounded
  session에서 검증한다. malformed/oversized/truncated frame은 process 결과로 수용하지
  않는다.
- 기존 Codex 전용 `ARI2` 실행 계약은 MCP에 재사용하지 않는다. 별도 `AMCP` binding은
  invocation/attempt, command catalog, bundle, Tool/runtime/capability/policy revision,
  input·credential-slot-set·workspace·nonce hash/count만 봉인한다.
- `AMCP` data frame은 방향·순서·크기·binding hash를 검증하고 소유 Buffer를 성공/실패
  모두에서 zeroize한다. native Broker와 opt-in production registry composition은
  구현되었으며, exact catalog path/SHA-256과 immutable bundle 전체 검증 중 하나라도
  실패하면 startup 또는 `adapter_unavailable`로 fail closed한다.
- Tool Engine의 durable invocation provenance는 adapter와 supervisor까지 그대로 전달한다.
  supervisor는 probe/invoke를 구분하고 invoke에서 exact input hash/count, Attempt
  generation, policy와 Tool/runtime/capability revision을 다시 검사한다. Broker 전송용
  nonce와 workspace path는 단일 소비 객체가 소유하며 authenticated transport가 복사한
  직후 성공/실패와 관계없이 zeroize한다.
- 실제 서비스는 `ARI2MCP10`만 MCP launch로 수용하며 restricted user token,
  suspended start, protected `tool-bundles` entrypoint, handle allowlist와
  kill-on-close Job Object를 적용한다. cancel, Host pipe loss, timeout, service stop에서
  전체 Job을 종료한 후에만 channel을 닫는다. 관리자 승인 설치와 실제 canary에서
  probe/invoke 3회, cancel/Host crash root·descendant orphan 0, credential output leak
  0과 crash 후 service boundary ready를 확인했다.
