# AC-07 Remote Agent PWA 최종 구현 보고서

상태: **코드 기준선 완료, 실제 원격 canary와 일반 remote bind 승인 대기**

기준일: 2026-08-01

## 1. 완료된 구현 범위

- Agent Host schema v9의 hash-only device/session/ceremony journal과 offline v8→v9
  migration/rollback
- ES256 WebAuthn pairing/assertion, exact origin/RP binding, one-shot challenge,
  short-lived HttpOnly session, CSRF와 token rotation
- 인증된 Inbox/Run/R1/artifact/diff 최소 projection과 local-only 강제 정책
- Work plan-or-clarify 계약, version-fenced answer reservation 및 raw answer 비저장
- HTTP session epoch를 재검증하는 authenticated WebSocket invalidation/revoke
- `/remote` 설치형 PWA의 질문 답변, 승인·거절, Run/Task, artifact와 diff summary
- 사설/CGNAT CIDR, TLS certificate/SAN/key, exact origin/RP ID, 1시간 이하 canary,
  loopback admin port를 요구하고 만료 시 process를 종료하는 non-loopback gate
- loopback admin에서만 발급하는 5분 one-shot hash-only pairing invitation

## 2. 보안 경계

브라우저는 Agent Host RPC token, provider/Forge credential, canonical path와 private
file content를 받지 않는다. 원격 route는 R1과 bounded metadata만 제공하고 R2/R3,
terminal, Settings/credential, Forge write route는 제공하지 않는다. forwarding
header는 신뢰하지 않으며 서버가 socket address를 주입한다.

clarification 답변 원문은 현재 provider 호출 메모리에서만 사용한다. durable state에는
gate/request hash와 answer commitment만 저장하고 provider 실패 시 원문을 폐기한 뒤
재응답 가능한 상태로 되돌린다. WebSocket payload도 content-free invalidation뿐이다.

Service Worker는 PWA shell만 cache하며 모든 `/api` 요청은 network-only/no-store다.
기본 `npm start`와 `npm run dev`는 loopback 전용이고 방화벽, public tunnel 또는
일반 remote bind를 자동 활성화하지 않는다.

## 3. 제한 원격 canary 실행 계약

non-loopback canary에는 다음 환경이 모두 필요하다.

```text
ARI_REMOTE_BIND_ENABLED=1
ARI_REMOTE_ORIGIN=https://<private-overlay-host>:<port>
ARI_REMOTE_RP_ID=<private-overlay-host>
ARI_REMOTE_TRUSTED_CIDRS=<private-or-cgnat-cidrs>
ARI_REMOTE_TLS_CERT_PATH=<canonical-certificate-path>
ARI_REMOTE_TLS_KEY_PATH=<canonical-private-key-path>
ARI_REMOTE_CANARY_MODE=1
ARI_REMOTE_CANARY_EXPIRES_AT=<future-ISO-time-within-1-hour>
ARI_REMOTE_ADMIN_PORT=<loopback-only-port>
```

먼저 `npm run preflight:ac07:remote-canary -- --hostname <private-overlay-ip>
--port <tls-port>`로 비밀값을 출력하지 않는 사전점검을 통과한다. 실제 실행은
`npm run dev:agent-cloud:remote-canary -- -RemoteHostname <private-overlay-ip>
-Port <tls-port>`를 사용한다. 이 launcher가 Agent Host와 production Web Gateway를
같은 임시 Host token 경계로 기동하고 종료 시 함께 drain한다. certificate validity,
SAN, key match, 로컬 interface, CIDR 또는 canary 만료 조건 하나라도 실패하면
listener를 열기 전에 종료한다.

기존 사설 PKI가 없을 때는 `npm run prepare:ac07:remote-canary:certificate --
-Fqdn <사용자-통제-FQDN> -ConfirmDnsControl`로 2일짜리 임시 서버 인증서와 공개
root 인증서를 준비할 수 있다. 생성기는 CA 개인키를 서명 직후 삭제하고 서버 key
ACL을 현재 사용자·SYSTEM·Administrators로 제한하며 DNS, trust store와 listener는
변경하지 않는다. WebAuthn RP ID에는 IP literal, 단일 호스트명 또는 제3자 wildcard
DNS를 사용하지 않는다.

## 4. 자동 검증 evidence

- `npm run check`: secret scan, 앱 TypeScript, Agent Host build, 전체 ESLint,
  Vitest `161 files / 1,237 tests` 통과(의도된 skip 1 file / 1 test), production
  Next.js build와 schema v9 Gateway/Host restart 통과
- 임시 canary 인증서 격리 검증: IP·single-label·DNS 통제 확인 누락 거절,
  leaf SAN 일치, root CA chain, private-key ACL, CA 개인키 삭제와 listener 미기동 확인
- clarification/store/orchestrator/public projection/Host coordinator 통합 테스트
- remote auth/projection/network policy와 startup gate 부정 테스트
- synthetic authenticated WebSocket revoke: close code `4001`, 재검증 주기 1초
- desktop/tablet/360px PWA E2E: 질문→R1 승인 흐름, overflow 0,
  serious/critical accessibility violation 0
- production build 기반 Playwright: 원격 Settings·mock Passkey·PWA를
  desktop/tablet/360px에서 `9/9` 통과
- production Gateway는 WebSocket을 포함한 `ari-web-server.mjs` custom server를
  직접 사용하며, restart gate도 같은 entrypoint를 재시작한다.

## 5. 남은 외부 acceptance

다음은 구현 문제가 아니라 사용자 장치와 사설 네트워크가 필요한 운영 canary다.

1. 실제 Windows Hello로 첫 credential 등록과 assertion
2. 별도 모바일 장치에서 private overlay/TLS PWA 설치와 로그인
3. 질문 답변, R1 승인·거절, Run/diff 조회
4. desktop에서 device revoke 후 모바일 HTTP token과 WebSocket이 즉시 차단되는지 확인
5. canary 만료 뒤 listener가 재시작되지 않는지 확인

이 evidence 전에는 AC07-01~04 전체를 production 완료로 표시하지 않으며 일반
remote bind도 활성화하지 않는다. rollback은 remote 환경을 제거하고 기본 loopback
start를 사용하는 것이다. schema는 Host v9와 Ari JSON v4를 유지한다.

Agent별·Model별 사용량은 제품 telemetry가 실제 측정한 값만 보고한다. 이번 구현
세션의 측정 telemetry는 제공되지 않아 사용량은 `측정 불가`다.
