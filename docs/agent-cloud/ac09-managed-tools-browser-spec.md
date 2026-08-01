# AC-09 Managed Tools & Browser Runtime 실행 규격

상태: **AC-09A Host-owned runtime binding 기준선 구현, 실제 Tool 실행은 비활성**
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

## 8. 현재 제한

AC-09A는 실행 준비 계약만 제공한다. MCP package 설치, credential 입력, probe,
process/network/browser 실행과 orchestrator tool call은 아직 비활성이다. AC-07의
DNS/TLS 실제 원격 canary와 remote bind도 이 단계와 분리해 계속 보류한다.
