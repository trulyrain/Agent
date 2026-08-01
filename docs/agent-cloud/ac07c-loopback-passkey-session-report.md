# AC-07C1 loopback Passkey·세션 기반 보고서

상태: **격리 구현 및 browser ceremony 검증 완료, 원격 접속 비활성**

기준일: 2026-08-01

## 결과

AC-07C1은 AC-07B의 durable device/session journal 위에 실제 WebAuthn 등록과
로그인, short-lived session을 연결한 첫 보안 slice다. 서버는 계속
`127.0.0.1`/`localhost` same-origin에서만 동작하며 LAN 또는 인터넷 bind를 열지
않는다.

- ES256/P-256 COSE public key의 bounded canonical CBOR parser
- registration의 challenge/origin/RP ID/UP/UV/credential ID 검증
- assertion signature, stored credential hash와 sign counter 검증
- pairing/authentication challenge의 첫 검증 시도 소비와 replay 거절
- pairing의 exact begin-origin/RP binding을 Host memory에 transient 보관
- bearer와 CSRF 원문을 저장하지 않는 Agent Host schema v9 session
- 15분 idle, 8시간 absolute expiry, token rotation과 device epoch revoke
- HttpOnly bearer cookie, SameSite Strict, double-submit CSRF
- loopback 전용 bounded rate limit과 no-store authentication/session API
- Settings Passkey 등록·로그인·rotation, 새로고침 session 재검증과 local revoke 정리

## 검증

집중 보안 검증:

```text
4 files / 17 tests passed
WebAuthn crypto, journal one-shot, Host runtime lifecycle, API cookie/CSRF/origin
```

browser ceremony E2E:

```text
desktop / tablet / mobile
inventory·revoke 3 passed
Passkey registration→authentication→rotation 3 passed
총 6 passed
```

production typecheck와 Next build도 통과했다. 실제 Windows Hello UI는 자동화된
mock WebAuthn과 별개의 운영 canary이므로 아직 완료 근거에 포함하지 않는다.

## 보안 경계

- access token은 JSON이나 JavaScript에 반환하지 않고 HttpOnly cookie에만 둔다.
- CSRF token은 browser cookie/header 비교 뒤 Host에는 SHA-256 hash만 전달한다.
- pairing secret은 one-shot ceremony response에만 존재하고 durable journal에는
  hash만 저장한다.
- WebAuthn public key와 credential hash는 Host 내부에만 있으며 inventory projection에
  포함하지 않는다.
- authentication challenge와 exact origin/RP binding은 Host memory에만 있고 Host
  restart 뒤 자동 복원하거나 재실행하지 않는다.

## 남은 활성화 차단 항목

- trusted private overlay와 TLS certificate/origin canary
- process-local rate limit의 durable 또는 single-owner Host 정책 승격
- authenticated `/api/remote` Inbox/Run/question/R1/diff 최소 projection
- device auth epoch를 구독하는 WebSocket과 revoke 즉시 disconnect
- mobile PWA, offline shell과 민감정보 없는 notification
- 실제 Windows Hello 등록/assertion/revoke canary

위 항목과 AC07-01~04 부정 테스트가 통과하기 전까지 remote bind는 계속
비활성이다.
