# AC-07C2 인증된 원격 Run 투영 보고서

상태: **loopback 최소 투영 구현, 원격 접속 비활성**

기준일: 2026-08-01

## 결과

AC-07C2는 AC-07C1의 Passkey session을 실제 관리 기능에 처음 연결한다. Next.js는
HttpOnly bearer와 CSRF proof를 hash로 바꿔 Agent Host에 전달하고, Host가 durable
device/session 상태와 operation policy를 판정한다. 브라우저가 Host RPC token,
credential 원문, Provider/Model 실행 snapshot이나 서버 파일 content를 받는 경로는
추가하지 않았다.

구현 범위는 다음과 같다.

- Inbox의 승인 대기 Run 최대 50개
- status와 최대 100개 제한이 있는 Run 목록
- plan/task/event가 최대 100 event로 제한된 Run 상세
- content 없는 artifact path/hash/size/media type manifest
- exact confirmation과 CSRF를 요구하는 R1 plan 승인·거절
- Host-owned capability 판정, 15분 idle sliding과 허용·거부 감사

Agent Host version은 `0.4.2-ac07c2`, durable schema는 v9, RPC protocol은 v3을
유지한다. 저장 schema migration은 없다.

## 보안 경계

- token과 CSRF 원문은 Host RPC, DB, audit, browser JSON에 기록하지 않는다.
- 미인증 요청은 Host/Store 접근 전에 거절한다.
- capability 거부의 내부 reason code는 browser error에 노출하지 않는다.
- remote projection에서 execution snapshot, provider/model, task metadata, event data,
  artifact content와 absolute path를 제외한다.
- loopback 인증 경계만 HTTP를 허용한다. `private-tls`는 TLS와 trusted private
  network 조건을 모두 통과해야 한다.
- R2/R3, terminal, Settings/credential, Forge write와 private file content는
  route 및 policy 양쪽에서 허용하지 않는다.

## 검증

집중 검증은 core policy, schema v9 journal, WebAuthn session runtime, RPC schema,
remote auth route와 projection route를 대상으로 수행했다.

```text
집중 검증: 7 files / 65 tests passed
빠른 gate: 95 files passed, 1 skipped / 791 tests passed, 1 skipped
전체 gate: 158 files passed, 1 skipped / 1,216 tests passed, 1 skipped
Next production build: passed
Agent Host gateway restart: PID/identity/lease epoch stable, durable event recovered
Secret scan: non-fixture credential candidate 0
```

skip은 저장소 기준선의 의도된 1건이며 이번 변경으로 추가된 실패나 미실행 검증이
아니다.

## 남은 활성화 차단 항목

- transient question response의 durable consume 계약
- Host-owned repository diff와 bounded redaction projection
- device epoch를 구독하는 WebSocket 즉시 disconnect
- mobile PWA와 민감 내용 없는 notification
- private overlay/TLS, durable rate limit과 실제 remote canary
- 실제 Windows Hello 수동 canary

위 항목과 AC07-01~04 전체 E2E가 통과하기 전까지 remote bind는 비활성이다.
