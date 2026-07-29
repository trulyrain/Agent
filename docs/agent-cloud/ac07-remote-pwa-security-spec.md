# AC-07 Remote PWA와 운영 보안 실행 규격

상태: **AC-07A 계약 구현 중, remote bind 비활성**

기준일: 2026-07-29

## 1. 목표와 활성화 원칙

AC-07은 Ari 서버 PC를 개인 Agent Cloud처럼 원격 관리하되, 기존
loopback-only 안전 경계를 인증 없는 LAN 공개로 바꾸지 않는다.

활성화 순서는 다음과 같다.

```text
순수 device/session/policy 계약
  -> Agent Host durable schema + offline migration/rollback
  -> passkey pairing + short-lived session
  -> dedicated /api/remote projection
  -> CSRF/origin/rate-limit/WebSocket revoke
  -> mobile PWA
  -> private overlay/TLS canary
  -> remote bind opt-in
```

앞 단계의 부정 테스트가 실패하면 다음 단계를 활성화하지 않는다.

## 2. 신뢰 경계

- 브라우저는 Agent Host RPC token, Provider/Forge credential과 서버 절대경로를
  소유하지 않는다.
- remote device는 WebAuthn credential과 서버가 발급한 short-lived session으로
  인증한다.
- bearer token, CSRF secret과 pairing secret은 원문으로 DB·로그·감사 이벤트나
  browser inventory에 저장하지 않는다.
- device와 session은 각각 `authEpoch`를 고정한다. device revoke는 epoch를
  증가시키고 해당 device의 active session을 같은 transaction에서 모두
  revoke한다.
- access token rotation 뒤 이전 token과 WebSocket은 즉시 사용할 수 없다.
- remote endpoint는 기존 전체 `/api`를 재사용하지 않고 최소 projection의
  `/api/remote` allowlist만 제공한다.

## 3. 기본 원격 권한

Beta remote device의 기본 권한은 다음으로 제한한다.

- Inbox, Run, Agent, artifact metadata, diff 읽기
- 질문 응답
- R1 승인

R2 승인은 device와 session에 별도 capability가 동시에 있을 때만 허용할
후속 옵션이다. 다음은 capability 이름이 있어도 원격에서 항상 거절한다.

- R3 승인
- terminal input
- Provider/Forge credential과 Settings 변경
- Forge write
- private file 내용

`전체 권한` UI 설정은 위 강제 정책을 우회하지 못한다.

## 4. Session 정책

- idle timeout: 15분
- absolute timeout: 8시간
- pairing challenge: 5분, one-shot
- mutation: exact HTTPS origin과 CSRF proof 필수
- 접속 경로: trusted private overlay/network와 TLS 필수
- public tunnel과 임의 forwarded host는 비활성
- rate limit은 device/session/operation 단위로 적용
- revoke는 HTTP token과 열린 WebSocket 양쪽에 같은 epoch를 적용

## 5. 저장 계약

AC-07A의 순수 계약은 다음을 분리한다.

- `RemoteDevice v1`
- `RemoteSession v1`
- `RemotePairingChallenge v1`
- public inventory projection
- immutable remote security audit

Agent Host durable schema에는 hash와 WebAuthn public credential만 저장한다.
실제 schema version 변경은 offline backup, round-trip, restart, rollback,
unknown/corrupt fail-closed 테스트와 함께 별도 묶음으로 수행한다.

## 6. 현재 구현과 중단 조건

현재 구현은 `src/core/remote-access.ts`의 strict Zod 계약, 최소 권한
operation policy, revoke/expiry 상태 전이와 detached schema v9/journal
후보까지다. 격리 SQLite에서 pairing one-shot, immutable hash binding,
session rotation, capability escalation 차단, atomic device/session revoke와
손상 capability fail-closed를 검증한다. 실제 Host schema version은 8로
유지한다.
remote route, PWA install surface와 network bind는 아직 활성화하지 않는다.

다음 중 하나라도 실패하면 remote bind를 제공하지 않는다.

- 미인증 요청의 metadata 노출
- revoked/stale session 허용
- TLS/origin/CSRF/private-network 검증 우회
- R3/local-only operation 허용
- raw token/pairing/CSRF secret 저장 또는 projection
- revoke 뒤 기존 WebSocket/token 생존
